/**
 * THE MEDIA-INCLUDE DIRECTIVE ALLOWLIST — what `rules.apply` lets reach the web server.
 *
 * WHY THIS EXISTS. The include is free text the paired engine renders and root PARSES:
 * root's rules-apply oneshot runs `apachectl -t` / `nginx -t` over it, and its
 * reload makes the root master process load it. A free-text include is therefore a
 * root door unless its directives are closed: Apache `LoadModule` (dlopen as root at -t),
 * `Include*` (reads any file as config), `ErrorLog`/`CustomLog "|cmd"` (piped loggers root
 * starts on reload); nginx `load_module`, `include`, `error_log`/`access_log` (files the
 * root master opens). The stamp check (D5) cannot close that: any caller can compute a
 * matching stamp. So the include may carry ONLY the directives phase 1's renderers emit
 * (src/core/media/publication_host_rules.ts), each with its value grammar, every path
 * it names must sit inside MEDIA_ROOT, and each statement only in the SCOPE the renderers
 * write it in. Anything else is refused BEFORE a byte is written or a command runs.
 *
 * SCOPE IS PART OF THE SHAPE (RCZ-048, RCZ-192). The include is loaded at the hosting site's
 * VHOST / server{} level, so a listed statement is only harmless where the renderers put it:
 * Apache `SetHandler none` inside `<Directory MEDIA_ROOT>` disables PHP for the media tree, at
 * the vhost top level (or in a top-level `<If>`/`<FilesMatch>`) it serves the SITE's PHP source
 * (wp-config.php); an nginx `location = /wp-config.php { }` with no content decision serves it
 * from the site's inherited `root`. So the top level holds only the renderers' outer statements
 * (Apache: `Alias <media URL>` and `<Directory MEDIA_ROOT>`; nginx: `location ^~ <media URL>/`),
 * every other statement only inside them, and every nginx location ends in a content decision
 * the allowlist judges (an alias under the alias law, or a `return`). The media URL is the
 * engine's `/dedalo/<DEDALO_MEDIA_DIR>` (one segment).
 *
 * HELD TO THE ENGINE'S RENDERERS by test/unit/publication_host_rules_allowlist_tripwire.test.ts:
 * every include the engine can render passes; a renderer that grows a directive is red
 * there, never a production refusal.
 *
 * RESIDUAL TRUST (stated, spec §2.6): what passes runs at REQUEST time as the web-server
 * user (rewrite, headers, `<If>` expressions), which is the trust D5 already gives the
 * paired engine. Nothing that passes executes, loads or opens anything as root.
 *
 * ZERO-DEPENDENCY: imports nothing, so the root-repo tripwire can load it.
 */

export type RulesServer = 'apache' | 'nginx';

export interface DirectiveRefusal {
  /** 1-based line of the offending directive in the submitted text. */
  readonly line: number;
  readonly directive: string;
  readonly why: string;
}

type Check = (args: readonly string[], mediaRoot: string | null) => string | null;

/** A path the include names must be MEDIA_ROOT or inside it; with no MEDIA_ROOT, none may be named. */
function confined(path: string | undefined, mediaRoot: string | null): string | null {
  if (mediaRoot === null) return 'this host has no MEDIA_ROOT, so the include may name no path';
  if (path === undefined) return 'a path is required';
  if (path.split('/').some(segment => segment === '..' || segment === '.')) return `path '${path}' has a '.' or '..' segment`;
  return path === mediaRoot || path.startsWith(`${mediaRoot}/`) ? null : `path '${path}' is outside MEDIA_ROOT`;
}

const exactly =
  (count: number, why: string): Check =>
  args =>
    args.length === count ? null : why;

/** The engine's media URL, `/dedalo/<DEDALO_MEDIA_DIR>` (a NAME: one segment, never `.`/`..`). */
const MEDIA_URL = /^\/dedalo\/([A-Za-z0-9._-]{1,64})$/;

/** Why `url` (without a trailing '/') is not the media URL the renderers write, or null. */
function mediaUrlProblem(url: string): string | null {
  const segment = MEDIA_URL.exec(url)?.[1];
  return segment === undefined || segment === '.' || segment === '..'
    ? `'${url}' is not the media URL /dedalo/<media dir> (the include is loaded at the site's top level: no other URL is its to take)`
    : null;
}

/* ── Apache ───────────────────────────────────────────────────────────────────────── */

/**
 * THE SAME THREE LAWS AS NGINX (RCY-103; RCX-114 closed only nginx). Root reads this text with
 * Apache's own readers — core's ap_getword_conf and mod_rewrite's parseargline split words on
 * apr_isspace (blank, tab, LF, VT, FF, CR), parseargline drops every word after the third and
 * reads `\`+blank as an escaped blank, substring_conf keeps a `\` unless it precedes the quote
 * or a `\`. A word this reader cut differently let `RewriteRule ^(.*)$<FF>http://…/$1<FF>[P] -`
 * pass as substitution `-` while Apache loaded a proxy rule. So:
 *   1. A BYTE THE TWO READERS COULD CUT DIFFERENTLY IS REFUSED: a directive line is printable
 *      ASCII and tab only (no VT, FF, CR, NUL, no-break space); a comment line may also carry
 *      non-ASCII text (the renderers write `Dédalo`), never a control byte nor a final `\`
 *      (Apache would continue the comment onto the next line). Inside a word a `\` may only
 *      precede a byte that is neither blank, quote nor `\` — both readers then keep it. And no `${`
 *      anywhere in a directive line: Apache replaces `${NAME}` in every word, quoted or not, with a
 *      `Define` or an environment variable of its own process before the directive sees it, so
 *      `Header always set X "${DB_PASSWORD}"` sends the web server's own secret (RDA-1790).
 *   2. A STATEMENT IS ACCEPTED ONLY WHEN ITS NAME IS A LISTED DIRECTIVE OR SECTION.
 *   3. ITS ARGUMENTS ARE ACCEPTED ONLY IN THE SHAPE THE RENDERERS WRITE. A value Apache
 *      INTERPRETS is closed: `Header always set|unset <name> ["<literal>"]` (no `%` format,
 *      no `expr=` — `expr=%{file:…}` sends any readable file to every visitor), `<If>` only
 *      `%{REQUEST_URI} =~ m#…#` and `RewriteCond` only `<path under MEDIA_ROOT> -f` (an
 *      expression's `file()` would be a request-time oracle on any readable file).
 *   4. ONLY IN THE SCOPE THE RENDERERS WRITE IT (RCZ-048). The include sits at VHOST level, where
 *      `<If>` sections merge LAST: a top-level `<If "%{REQUEST_URI} =~ m#\.php#i"> SetHandler none`
 *      serves every .php of the site as source. So the top level holds only `Alias <media URL>
 *      <path under MEDIA_ROOT>` and `<Directory <path under MEDIA_ROOT>>` (never nested: Apache
 *      refuses a <Directory> in a <Directory>, and Alias has no directory context); every other
 *      directive and section only inside an open confined <Directory> (APACHE_TOP_LEVEL).
 */

const REWRITE_FLAGS = /^\[(?:L|NC|R=404)(?:,(?:L|NC|R=404))*\]$/;
const COND_FLAGS = /^\[(?:NC|OR)(?:,(?:NC|OR))*\]$/;
const MODULE_TEST = /^!?mod_[a-z0-9_]+\.c$/;
const APACHE_HEADER_NAME = /^[A-Za-z][A-Za-z0-9-]*$/;
/** Words (condition included) of each Header action the renderers write. */
const HEADER_ARITY: Readonly<Record<string, number>> = Object.freeze({ set: 4, unset: 3 });
/** What makes a Header value more than a literal: a mod_headers format specifier, or an expression. */
const HEADER_INTERPRETED = /%|^expr=/i;
/**
 * The `<If>` expressions the renderers write: request-URI regex tests (`=~`/`!~`, `m#…#[i]`, no `#`
 * inside) joined by `||`/`&&` — no function (`file()`), no other variable.
 */
const IF_URI_TERM = '%\\{REQUEST_URI\\} [=!]~ m#[^#]+#i?';
const IF_URI_TEST = new RegExp(`^${IF_URI_TERM}(?: (?:\\|\\||&&) ${IF_URI_TERM})*$`);
/** A RewriteCond test path: path bytes and `$` only (no `%{…}`, no `${map:…}`); a `$` only in COND_PUB_MARKER. */
const COND_PATH = /^[A-Za-z0-9._/$-]+$/;
/** What a `\` may NOT precede (law 1): the readers differ on a blank, a quote and a `\`. */
const APACHE_UNESCAPABLE = new Set([' ', '\t', '"', "'", '\\']);
// biome-ignore lint/suspicious/noControlCharactersInRegex: the control bytes ARE the refusal
const CONTROL_BYTE = /[\x00-\x08\x0a-\x1f\x7f]/;
const DIRECTIVE_LINE = /^[\t\x20-\x7e]*$/;

function headerProblem(args: readonly string[]): string | null {
  const [condition, action = '', name = '', value = ''] = args;
  const arity = Object.hasOwn(HEADER_ARITY, action) ? HEADER_ARITY[action] : -1;
  if (condition !== 'always' || args.length !== arity || !APACHE_HEADER_NAME.test(name)) {
    return "only 'Header always set <name> \"<value>\"' or 'Header always unset <name>'";
  }
  return HEADER_INTERPRETED.test(value) ? 'a header value is a literal: no % format specifier, no expr=' : null;
}

function rewriteCondProblem(args: readonly string[], root: string | null): string | null {
  const [path = '', test, flags = '[OR]'] = args;
  if ((test !== '-f' && test !== '!-f') || args.length > 3 || !COND_FLAGS.test(flags)) {
    return "only '<path under MEDIA_ROOT> -f|!-f' with [NC,OR] flags";
  }
  if (!COND_PATH.test(path)) return 'the test path is path bytes and $N back-references only';
  return confined(path, root) ?? (path.includes('$') && path.slice(root?.length ?? 0) !== COND_PUB_MARKER ? COND_SHAPE : null);
}

/** The one back-referenced test path the renderer writes, under MEDIA_ROOT. */
const COND_PUB_MARKER = '/.publication/pub/$1_$2';
const COND_RULE_FOLLOWS = 'the RewriteCond above names $1 and $2: only its RewriteRule may follow it';
const COND_SHAPE = 'a back-reference in a test path stands only in <MEDIA_ROOT>/.publication/pub/$1_$2';

/**
 * WHAT `$1` AND `$2` CAN HOLD IS THE NEXT RULE'S TO SAY (RDA-493, the Apache twin of ifVariableProblem):
 * mod_rewrite fills them from the RewriteRule that follows the condition, so `^a(\.\.)/(.*)$` turned the
 * marker test into "does this file of the machine exist". A condition that names them is followed at once
 * by its rule (other conditions may stand between), and that rule's groups 1 and 2 are the renderer's own.
 */
function condRuleProblem(name: string, args: readonly string[]): string | null {
  if (name === 'rewritecond') return null;
  if (name !== 'rewriterule') return COND_RULE_FOLLOWS;
  const groups = regexGroups(args[0] ?? '');
  if (groups === null) return UNFOLLOWED;
  const body = (number: number): string | undefined => {
    const found = groups.find(entry => entry.group.number === number);
    return found && args[0]?.slice(found.group.open, found.close + 1);
  };
  return body(1) === `(${MARKER_SECTION})` && body(2) === `(${MARKER_ID})`
    ? null
    : `its groups 1 and 2 feed the RewriteCond above: they must be (${MARKER_SECTION}) and (${MARKER_ID})`;
}

function rewriteRuleProblem(args: readonly string[]): string | null {
  const [, substitution, flags = '[L]'] = args;
  return args.length <= 3 && substitution === '-' && REWRITE_FLAGS.test(flags)
    ? null
    : "substitution '-' and [L,NC,R=404] flags only (no proxy, no redirect target)";
}

/**
 * `Alias <url> <path>` judged by WHAT APACHE SERVES, not the path string alone (the RCY-374 law, its
 * Apache twin): mod_alias replaces the matched URL prefix with the path and appends the rest of the
 * URI as it is — so `Alias /m/ "<ROOT>"` serves GET /m/_old/x from `<ROOT>_old/x`, a SIBLING of
 * MEDIA_ROOT that a distro's `<Directory /var/www>` grant covers. A URL ending in '/' therefore needs a
 * path ending in '/'. A URL without one matches only at a segment end (/m, /m/…; never /mx), so its
 * path may end either way (the renderer writes `Alias /dedalo/media "<ROOT>"`).
 */
function apacheAliasProblem(args: readonly string[], root: string | null): string | null {
  const [url = '', path = ''] = args;
  if (args.length !== 2) return 'takes a URL and a path';
  const urlProblem = mediaUrlProblem(url.replace(/\/$/, ''));
  if (urlProblem !== null) return urlProblem;
  if (url.endsWith('/') && !path.endsWith('/')) {
    return "a URL ending in '/' needs a path ending in '/' (Apache appends the rest of the URL to the path)";
  }
  return confined(path, root);
}

const APACHE_DIRECTIVES: Readonly<Record<string, Check>> = Object.freeze({
  alias: apacheAliasProblem,
  allowoverride: args => (args.length === 1 && args[0]?.toLowerCase() === 'none' ? null : "only 'AllowOverride None'"),
  require: args =>
    args.length === 2 && args[0] === 'all' && (args[1] === 'granted' || args[1] === 'denied')
      ? null
      : "only 'Require all granted|denied'",
  sethandler: args => (args.length === 1 && args[0]?.toLowerCase() === 'none' ? null : "only 'SetHandler none'"),
  addhandler: args =>
    args.length >= 2 && args[0] === 'default-handler' ? null : "only 'AddHandler default-handler <ext>...'",
  options: args =>
    args.length > 0 && args.every(arg => /^-[A-Za-z]+$/.test(arg)) ? null : 'only negative options (-Indexes, -ExecCGI)',
  header: headerProblem,
  rewriteengine: args => (args.length === 1 && /^(on|off)$/i.test(args[0] ?? '') ? null : "only 'RewriteEngine On|Off'"),
  rewritecond: rewriteCondProblem,
  rewriterule: rewriteRuleProblem,
});

const APACHE_SECTIONS: Readonly<Record<string, Check>> = Object.freeze({
  directory: (args, root) => (args.length === 1 ? confined(args[0], root) : 'takes one path'),
  filesmatch: exactly(1, 'takes one pattern'),
  ifmodule: args => (args.length === 1 && MODULE_TEST.test(args[0] ?? '') ? null : 'takes one [!]mod_<name>.c'),
  if: args => (args.length === 1 && IF_URI_TEST.test(args[0] ?? '') ? null : "only '<If \"%{REQUEST_URI} =~|!~ m#<regex>#[i] [|| …]\">'"),
});

/**
 * LAW 4: the statements the vhost top level may hold (lowercase names). Every other one is
 * accepted only inside an open <Directory> (whose path the section check already confined).
 */
const APACHE_TOP_LEVEL: ReadonlySet<string> = new Set(['alias', 'directory']);

/** Law 4 over one accepted statement and the sections open around it (outermost first). */
function apacheScopeProblem(name: string, open: readonly string[]): string | null {
  const key = name.toLowerCase();
  if (APACHE_TOP_LEVEL.has(key)) {
    return open.length === 0 ? null : `'${name}' stands only at the include's top level (never inside <${open.at(-1)}>)`;
  }
  return open[0] === 'directory'
    ? null
    : `'${name}' is accepted only inside <Directory <path under MEDIA_ROOT>> (the include is loaded at the site's vhost level)`;
}

/** Law 1 over one raw line (before any trim): why its bytes are not accepted, or null. */
function apacheLineBytes(line: string): string | null {
  const body = line.replace(/^[ \t]+/, '');
  if (!body.startsWith('#')) {
    if (!DIRECTIVE_LINE.test(line)) return 'a directive line is printable ASCII and tab only (no CR, VT, FF, NUL, non-ASCII)';
    return line.includes('${') ? 'a directive line holds no ${NAME} (Apache replaces it with a value of its own configuration or environment)' : null;
  }
  if (CONTROL_BYTE.test(body)) return 'a comment line carries no control byte (no CR, VT, FF, NUL)';
  return body.endsWith('\\') ? 'a comment line may not end in \\ (Apache continues it onto the next line)' : null;
}

/** The index after the byte (or accepted `\` pair) at `i` (law 1), or why that pair is not accepted. */
function apacheStep(text: string, i: number): number | string {
  if (text[i] !== '\\') return i + 1;
  const next = text[i + 1];
  return next === undefined || APACHE_UNESCAPABLE.has(next)
    ? 'a \\ may only precede a byte that is not blank, a quote or \\ (Apache readers differ on those)'
    : i + 2;
}

/** The index of the first byte from `i` that `stop` accepts (or the end), stepping over `\` pairs; or why not. */
function apacheScan(text: string, i: number, stop: (ch: string) => boolean): number | string {
  let at: number | string = i;
  while (typeof at === 'number' && at < text.length && !stop(text[at] as string)) at = apacheStep(text, at);
  return at;
}

const isBlank = (ch: string): boolean => ch === ' ' || ch === '\t';

/** One word starting at the non-blank `i`: [its text, the index after it], or why not. */
function apacheWord(text: string, i: number): [string, number] | string {
  if (text[i] === "'") return 'a word starting with a single quote is not accepted (Apache groups it as a quoted value)';
  if (text[i] !== '"') {
    const end = apacheScan(text, i, isBlank);
    return typeof end === 'string' ? end : [text.slice(i, end), end];
  }
  const close = apacheScan(text, i + 1, ch => ch === '"');
  if (typeof close === 'string') return close;
  return close >= text.length ? 'unbalanced quote' : [text.slice(i + 1, close), close + 1];
}

/**
 * Apache argument words: blank/tab-separated (law 1 left no other separator), double quotes
 * grouped and stripped, every accepted `\` pair kept as both readers keep it. Apache
 * (ap_getword_conf) also groups a word that STARTS with a single quote; the renderers never
 * write one, so that shape is refused rather than read a second way. Returns the words, or why not.
 */
function apacheWords(text: string): string[] | string {
  const words: string[] = [];
  let i = 0;
  while (i < text.length) {
    if (isBlank(text[i] as string)) {
      i++;
      continue;
    }
    const word = apacheWord(text, i);
    if (typeof word === 'string') return word;
    words.push(word[0]);
    i = word[1];
  }
  return words;
}

/** The check a name resolves to: OWN properties only (`constructor` is no directive). */
function apacheCheck(isSection: boolean, name: string): Check | undefined {
  const table = isSection ? APACHE_SECTIONS : APACHE_DIRECTIVES;
  const key = name.toLowerCase();
  return Object.hasOwn(table, key) ? table[key] : undefined;
}

/** What a line is read against: the open sections, and whether a RewriteCond above still waits for the rule that fills its `$1`/`$2`. */
interface ApacheOpen {
  readonly sections: string[];
  marker: boolean;
}

function nextMarker(waiting: boolean, name: string, args: readonly string[]): boolean {
  return name === 'rewritecond' && (waiting || (args[0] ?? '').includes('$'));
}

/** A closing `</name>` line against the open sections. */
function apacheClose(raw: string, line: number, open: ApacheOpen): DirectiveRefusal | null {
  if (open.marker) return { line, directive: raw, why: COND_RULE_FOLLOWS };
  const name = raw.slice(2).replace(/>$/, '').trim().toLowerCase();
  return raw.endsWith('>') && open.sections.pop() === name ? null : { line, directive: raw, why: 'unbalanced section' };
}

/** A statement line's words (a section's between `<` and `>`), or why not. */
function apacheParts(raw: string, isSection: boolean): string[] | string {
  if (isSection && !raw.endsWith('>')) return 'unterminated section';
  return apacheWords(isSection ? raw.slice(1, -1) : raw);
}

/** Laws 2 and 3 over one statement's name and arguments. */
function apacheJudge(name: string, args: readonly string[], isSection: boolean, mediaRoot: string | null): string | null {
  if (args.some(arg => arg.startsWith('|'))) return 'a value starting with | (a piped program) is never accepted';
  const check = apacheCheck(isSection, name);
  return check === undefined ? `not a ${isSection ? 'section' : 'directive'} the media include may carry` : check(args, mediaRoot);
}

/** One directive or opening-section line; an accepted section is pushed on `open`. */
function apacheStatement(raw: string, line: number, open: ApacheOpen, mediaRoot: string | null): DirectiveRefusal | null {
  const isSection = raw.startsWith('<');
  const words = apacheParts(raw, isSection);
  if (typeof words === 'string') return { line, directive: raw, why: words };
  const [name = '', ...args] = words;
  const why = apacheJudge(name, args, isSection, mediaRoot) ?? apacheScopeProblem(name, open.sections) ?? (open.marker ? condRuleProblem(name.toLowerCase(), args) : null);
  if (why !== null) return { line, directive: name, why };
  open.marker = nextMarker(open.marker, name.toLowerCase(), args);
  if (isSection) open.sections.push(name.toLowerCase());
  return null;
}

/** One raw line: its refusal, or null (a blank line and a comment are nothing). */
function apacheLine(text: string, line: number, open: ApacheOpen, mediaRoot: string | null): DirectiveRefusal | null {
  const bytes = apacheLineBytes(text);
  if (bytes !== null) return { line, directive: '(bytes)', why: bytes };
  const raw = text.trim();
  if (raw === '' || raw.startsWith('#')) return null;
  if (raw.endsWith('\\')) return { line, directive: '(continuation)', why: 'line continuations are not accepted' };
  return raw.startsWith('</') ? apacheClose(raw, line, open) : apacheStatement(raw, line, open, mediaRoot);
}

function refuseApache(text: string, mediaRoot: string | null): DirectiveRefusal | null {
  const open: ApacheOpen = { sections: [], marker: false };
  const lines = text.split('\n');
  for (let index = 0; index < lines.length; index++) {
    const refused = apacheLine(lines[index] as string, index + 1, open, mediaRoot);
    if (refused !== null) return refused;
  }
  return open.sections.length === 0 ? null : { line: lines.length, directive: `<${open.sections.at(-1)}>`, why: 'unclosed section' };
}

/* ── nginx ────────────────────────────────────────────────────────────────────────── */

/**
 * AN ALLOWLIST PARSER, FAIL CLOSED (RCX-114). Root reads this text with nginx's own tokenizer
 * (ngx_conf_read_token), so a statement boundary this module places differently from nginx is
 * a root door: the first lexer ran a `${` to the next `}` across `;` and newlines, nginx ends
 * that word at the `;`, and `add_header N${x V; access_log /etc/cron.d/x; … }` reached root's
 * configtest and reload. Three laws close the CLASS, not that spelling:
 *
 *   1. A TOKEN IS ACCEPTED ONLY IN A SHAPE BOTH READERS CUT THE SAME WAY. Outside a quote a
 *      word holds NGINX_WORD_CHAR, a `\` + NGINX_ESCAPED pair, a `$`, or a whole `${name}` —
 *      and ends where nginx ends it (blank, `;`, `{`). Every shape nginx reads otherwise than a
 *      plain reader would is refused, never interpreted: a quote, `#` or `}` inside a word, a
 *      `\` before a separator, a `${` that is not `${name}`, anything glued to a closing quote,
 *      a line break inside a quote, a byte that is not printable ASCII (nginx separates words
 *      at blank, tab, CR and LF only: a form feed or a no-break space is part of ITS word).
 *   2. A STATEMENT IS ACCEPTED ONLY WHEN ITS UNQUOTED FIRST WORD IS A LISTED DIRECTIVE, closed
 *      the way that directive closes (`;` or `{`).
 *   3. ITS ARGUMENTS ARE ACCEPTED ONLY IN THAT DIRECTIVE'S GRAMMAR: every path under
 *      MEDIA_ROOT, `if` only the file test the renderers write, `return` only a status.
 *   4. ONLY IN THE SCOPE THE RENDERERS WRITE IT, AND EVERY LOCATION DECIDES ITS CONTENT (RCZ-192).
 *      The include is loaded inside the site's server{}: a top-level `location = /wp-config.php { }`
 *      (or `location ~ \.php$ { }`) wins the site's PHP handler and, having no content decision,
 *      serves the PHP SOURCE from the site's inherited `root`; a top-level `return 503;` takes the
 *      site down. So the top level holds only the renderer's outer `location ^~ <media URL>/ {…}`
 *      (no other top-level statement); each directive stands only in the block kinds listed for
 *      it (NginxDirective.parents); and every `location` closes only after a direct `alias`
 *      (judged by the alias law) or `return`, every `if` only after a direct `return` — a block
 *      with neither would serve from the inherited root, outside MEDIA_ROOT.
 * Anything not positively recognised is refused before a byte is written.
 */

type NginxToken = {
  readonly kind: 'word' | '{' | '}' | ';';
  readonly text: string;
  readonly line: number;
  /** A word written between quotes (its text is the content, escapes kept). */
  readonly quoted: boolean;
};

/** The words of the innermost OPEN block statement (`location ~ "…"`); undefined at the top level. */
type Enclosing = readonly NginxToken[] | undefined;

type NginxCheck = (args: readonly NginxToken[], mediaRoot: string | null, enclosing: Enclosing) => string | null;

interface NginxDirective {
  readonly block: boolean;
  readonly check: NginxCheck;
  /** The block kinds it may stand directly in (law 4); the top level is judged apart (outerLocationProblem). */
  readonly parents: readonly string[];
  /** It is a content decision for the block it stands in (law 4: alias, return). */
  readonly decides: boolean;
}

const plain = (token: NginxToken | undefined, pattern: RegExp): boolean =>
  token !== undefined && !token.quoted && pattern.test(token.text);

const LOCATION_MODIFIER = /^(?:=|~|~\*|\^~)$/;
/** `if (-f <path>)` / `if (!-f <path>)`: the one condition the renderers write (Rule B's marker test). */
const IF_FILE_TEST = /^\(!?-f$/;
const IF_FILE_PATH = /^[A-Za-z0-9._/${}-]+\)$/;
const HEADER_NAME = /^[A-Za-z][A-Za-z0-9-]*$/;

function locationProblem(args: readonly NginxToken[]): string | null {
  const [first, second, extra] = args;
  if (first === undefined || extra !== undefined) return 'takes [modifier] uri';
  if (second === undefined) return plain(first, /^\//) ? null : 'a location without a modifier takes a /path';
  if (!plain(first, LOCATION_MODIFIER)) return 'the modifier is one of = ~ ~* ^~';
  const regex = first.text.startsWith('~');
  return regex || second.text.startsWith('/') ? (second.text === '' ? 'takes a uri' : null) : 'a prefix location takes a /path';
}

/**
 * The two marker paths the engine's renderers write in `if (-f …)`: the auth marker (its key comes from
 * the host map: 128 hex characters or `_invalid_`) and the publication marker of the record the file name names.
 */
const IF_AUTH_MARKER = /^\/\.publication\/auth\/\$(?:dedalo_auth_key|\{dedalo_auth_key\})$/;
const IF_PUB_MARKER = /^\/\.publication\/pub\/\$\{dd_s\}_\$\{dd_i\}$/;
const IF_SHAPES =
  'a variable in `if (-f <path>)` stands only in <MEDIA_ROOT>/.publication/auth/$dedalo_auth_key or <MEDIA_ROOT>/.publication/pub/${dd_s}_${dd_i}';

function ifProblem(args: readonly NginxToken[], mediaRoot: string | null, enclosing: Enclosing): string | null {
  const [test, path, extra] = args;
  if (!plain(test, IF_FILE_TEST) || !plain(path, IF_FILE_PATH) || extra !== undefined) {
    return 'only the file test `if (-f <path>)` or `if (!-f <path>)`';
  }
  const target = (path as NginxToken).text.slice(0, -1);
  return confined(target, mediaRoot) ?? (target.includes('$') ? ifVariableProblem(target.slice(mediaRoot?.length ?? 0), enclosing) : null);
}

/**
 * A VARIABLE IN A FILE TEST IS JUDGED BY WHAT IT CAN HOLD, not by its name (RDA-493): with
 * `(?<p>\.\.)` captured, `if (-f <ROOT>/$p/$p/etc/passwd)` answered any visitor whether any file of the
 * machine exists. So only the renderers' own two marker paths are accepted, and `dd_s`/`dd_i` must be the
 * groups the renderers declare in the enclosing regex: letters and digits, digits — never a dot or a slash.
 */
function ifVariableProblem(inRoot: string, enclosing: Enclosing): string | null {
  if (IF_AUTH_MARKER.test(inRoot)) return null;
  if (!IF_PUB_MARKER.test(inRoot)) return IF_SHAPES;
  const [head, modifier, regex] = enclosing ?? [];
  const inRegexLocation = head?.text === 'location' && (modifier?.text === '~' || modifier?.text === '~*') && regex !== undefined;
  if (!inRegexLocation) return 'the publication marker test stands directly inside the regex location that captures dd_s and dd_i';
  return markerGroupProblem(regex.text, 'dd_s', MARKER_SECTION) ?? markerGroupProblem(regex.text, 'dd_i', MARKER_ID);
}

/** What the two captures of a publication marker may hold: a section tipo, a section id (protection.ts MEDIA_FILENAME_GRAMMAR). */
const MARKER_SECTION = '[a-z0-9]+';
const MARKER_ID = '[0-9]+';

/** Why capture `name` of `pattern` is not exactly `(?<name>body)`, or null. */
function markerGroupProblem(pattern: string, name: string, body: string): string | null {
  const found = namedGroup(pattern, name);
  if (typeof found === 'string') return found;
  const wanted = `(?<${name}>${body})`;
  return pattern.slice(found.group.open, found.close + 1) === wanted ? null : `the capture '${name}' must be ${wanted}`;
}

function addHeaderProblem(args: readonly NginxToken[]): string | null {
  const [name, value, always, extra] = args;
  const shaped = value !== undefined && extra === undefined && (always === undefined || plain(always, /^always$/));
  if (!shaped) return 'name value [always]';
  return plain(name, HEADER_NAME) ? null : 'the header name is letters, digits and - only';
}

/**
 * THE ALIAS LAW (RCY-374). nginx REPLACES the matched location prefix with the alias, so the
 * alias STRING starting under MEDIA_ROOT proves nothing: `location /m { alias <ROOT>/; }` serves
 * GET /m../x from <ROOT>/../x (`m..` is no dot segment: the URI is already normal), and
 * `location /m/ { alias <ROOT>; }` serves /m/x from <ROOT>x, a sibling. A regex capture is no
 * better: `location ~ ^/m(?<p>.*)$ { alias <ROOT>/$p; }` captures `../x` from the same URI. What
 * nginx SERVES must stay under MEDIA_ROOT, so alias is accepted only:
 *   - directly inside a `location` (never `=`, never inside `if`; the renderers write neither);
 *   - in a prefix location (none or `^~`): no variable, and the location URI AND the alias both
 *     end in `/` — the served path is then <alias> + a remainder that starts a whole segment;
 *   - in a regex location: no variable (one fixed path), or `<path under MEDIA_ROOT>/$<name>`
 *     with the variable LAST, where <name> is a named capture `(?<name>…)` that directly follows
 *     a literal `/`, holds no top-level `|`, and runs to the end of the URI (`…$)` or `…)$`): the
 *     capture is then whole segments of the normalized URI, never a `..`.
 */
/** `<path>/$<name>` or `<path>/${name}`: ONE variable, last. */
const ALIAS_CAPTURE = /^([^$]*)\/\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?$/;

function aliasProblem(args: readonly NginxToken[], mediaRoot: string | null, enclosing: Enclosing): string | null {
  const [alias, extra] = args;
  if (alias === undefined || extra !== undefined) return 'takes one path';
  if (alias.text.includes('\\')) return 'an alias holds no \\';
  return aliasPlaceProblem(alias.text, enclosing ?? [], mediaRoot);
}

type AliasPlace = (alias: string, uri: string, mediaRoot: string | null) => string | null;

function prefixAliasProblem(alias: string, uri: string, mediaRoot: string | null): string | null {
  if (alias.includes('$')) return 'an alias in a prefix location names no variable';
  if (!uri.endsWith('/') || !alias.endsWith('/')) {
    return "a prefix location's URI and its alias both end in '/' (nginx replaces the prefix with the alias)";
  }
  return confined(alias, mediaRoot);
}

function regexAliasProblem(alias: string, pattern: string, mediaRoot: string | null): string | null {
  const match = ALIAS_CAPTURE.exec(alias);
  if (match !== null) return confined(match[1] as string, mediaRoot) ?? captureProblem(pattern, match[2] as string);
  return alias.includes('$')
    ? 'in a regex location the alias is <path under MEDIA_ROOT>/$<named capture>, the capture last and alone'
    : confined(alias, mediaRoot);
}

/** Where an alias may stand, by its location's modifier ('' = none). `=` is not one: the renderers write none. */
const ALIAS_PLACES: Readonly<Record<string, AliasPlace>> = Object.freeze({
  '': prefixAliasProblem,
  '^~': prefixAliasProblem,
  '~': regexAliasProblem,
  '~*': regexAliasProblem,
});

function aliasPlaceProblem(alias: string, enclosing: readonly NginxToken[], mediaRoot: string | null): string | null {
  const [head, first, second] = enclosing;
  if (head?.text !== 'location' || first === undefined) return 'alias is accepted only directly inside a location';
  const place = aliasPlace(second === undefined ? '' : first.text);
  return place === undefined
    ? 'alias is accepted only in a prefix (none or ^~) or a regex location'
    : place(alias, (second ?? first).text, mediaRoot);
}

function aliasPlace(modifier: string): AliasPlace | undefined {
  return Object.hasOwn(ALIAS_PLACES, modifier) ? ALIAS_PLACES[modifier] : undefined;
}

/** One `(` of a PCRE as the scanner met it. */
interface RegexGroup {
  readonly open: number;
  readonly name: string | null;
  /** Its capture number, 1-based by opening bracket (null: it captures nothing). */
  readonly number: number | null;
  /** A `|` at this group's own level was met. */
  alternation: boolean;
}

interface RegexScan {
  readonly stack: RegexGroup[];
  /** Every group closed so far, with its closing index. */
  readonly closed: ClosedGroup[];
  captures: number;
}

interface ClosedGroup {
  readonly group: RegexGroup;
  readonly close: number;
}

/** A PCRE escape this scan cannot follow (`\Q…\E` quotes the rest; `\c` eats the next byte). */
const OPAQUE_ESCAPE = /^\\[QEc]/;
const NAMED_GROUP = /^\(\?<([A-Za-z_][A-Za-z0-9_]*)>/;
/**
 * THE GROUP OPENERS THIS SCAN FOLLOWS, and no other (RDA-416): `(`, `(?:`, `(?!`, `(?<name>` — the
 * renderers' own. Every other `(?…` or `(*…` is refused, never read as an ordinary group: a comment
 * `(?#…)` holds text PCRE skips (a `[` in it hid the real capture from this scan), `(?x)` starts
 * comments at `#`, `(?|`/`(?J)`/`(?P<` renumber or duplicate captures, `(*…)` is a control verb.
 */
const FOLLOWED_GROUP = /^\((?:\?(?::|!|<[A-Za-z_][A-Za-z0-9_]*>)|(?![?*]))/;
/** A whole character class (a leading `]` is literal, `\` pairs skipped; `\Q`, `\E` and `\c` change what closes it: not followed). */
const CHARACTER_CLASS = /^\[\^?\]?(?:\\[^QEc]|[^\]\\])*\]/;
const UNFOLLOWED =
  'the regex uses a construct this check does not follow (\\Q, \\E, \\c, a group other than ( (?: (?! (?<name>, a (*…) verb, a POSIX class, an open [)';

/** The index after the class opening at `start`, or -1 (unclosed, or a POSIX `[:…:]` this scan does not follow). */
function classEnd(pattern: string, start: number): number {
  const match = CHARACTER_CLASS.exec(pattern.slice(start));
  return match === null || match[0].includes('[:') ? -1 : start + match[0].length;
}

function markAlternation(stack: readonly RegexGroup[]): void {
  const top = stack.at(-1);
  if (top !== undefined) top.alternation = true;
}

/** The index after the non-paren token at `i`, or -1 when the scan cannot follow the pattern. */
function regexStep(pattern: string, i: number, stack: readonly RegexGroup[]): number {
  const ch = pattern[i];
  if (ch === '\\') return OPAQUE_ESCAPE.test(pattern.slice(i, i + 2)) ? -1 : i + 2;
  if (ch === '[') return classEnd(pattern, i);
  if (ch === '|') markAlternation(stack);
  return i + 1;
}

/** Push the group opening at `i`, or -1 when its opener is not one this scan follows. */
function openGroup(pattern: string, i: number, scan: RegexScan): number {
  const rest = pattern.slice(i);
  if (!FOLLOWED_GROUP.test(rest)) return -1;
  const name = NAMED_GROUP.exec(rest)?.[1] ?? null;
  const captures = name !== null || rest[1] !== '?';
  if (captures) scan.captures += 1;
  scan.stack.push({ open: i, name, number: captures ? scan.captures : null, alternation: false });
  return i + 1;
}

/** The index after the token at `i` (groups pushed and popped), or -1. */
function regexToken(pattern: string, i: number, scan: RegexScan): number {
  const ch = pattern[i];
  if (ch === '(') return openGroup(pattern, i, scan);
  if (ch !== ')') return regexStep(pattern, i, scan.stack);
  const closed = scan.stack.pop();
  if (closed !== undefined) scan.closed.push({ group: closed, close: i });
  return i + 1;
}

/** Every group of `pattern`, or null when it holds a construct the scan does not follow. */
function regexGroups(pattern: string): readonly ClosedGroup[] | null {
  const scan: RegexScan = { stack: [], closed: [], captures: 0 };
  for (let i = 0; i < pattern.length; ) {
    i = regexToken(pattern, i, scan);
    if (i === -1) return null;
  }
  return scan.closed;
}

/** The named group `name` with its closing index, or why the scan could not find exactly one. */
function namedGroup(pattern: string, name: string): ClosedGroup | string {
  const groups = regexGroups(pattern);
  if (groups === null) return UNFOLLOWED;
  const found = groups.filter(entry => entry.group.name === name);
  if (found.length > 1) return `the capture '${name}' is named twice`;
  return found[0] ?? `'$${name}' is not a named capture (?<${name}>…) of the location's regex`;
}

/** The capture closing at `close` runs to the end of the URI: `…)$`, or `…$)` closing the pattern. */
function runsToEnd(pattern: string, close: number): boolean {
  const rest = pattern.slice(close + 1);
  return rest === '$' || (rest === '' && pattern.endsWith('$)') && !pattern.endsWith('\\$)'));
}

/** Why capture `name` of `pattern` is not whole URI segments to the end, or null. */
function captureProblem(pattern: string, name: string): string | null {
  const found = namedGroup(pattern, name);
  if (typeof found === 'string') return found;
  if (pattern[found.group.open - 1] !== '/') return `the capture '${name}' must directly follow a '/' (a whole URI segment)`;
  if (found.group.alternation) return `the capture '${name}' holds a top-level |`;
  return runsToEnd(pattern, found.close) ? null : `the capture '${name}' must run to the end of the URI ($)`;
}

const IN_LOCATION = Object.freeze(['location']);

const NGINX_DIRECTIVES: Readonly<Record<string, NginxDirective>> = Object.freeze({
  location: { block: true, check: locationProblem, parents: IN_LOCATION, decides: false },
  if: { block: true, check: ifProblem, parents: IN_LOCATION, decides: false },
  return: {
    block: false,
    check: args => (args.length === 1 && plain(args[0], /^\d{3}$/) ? null : 'only a status code'),
    parents: Object.freeze(['location', 'if']),
    decides: true,
  },
  deny: {
    block: false,
    check: args => (args.length === 1 && plain(args[0], /^all$/) ? null : "only 'deny all'"),
    parents: IN_LOCATION,
    decides: false,
  },
  alias: { block: false, check: aliasProblem, parents: IN_LOCATION, decides: true },
  add_header: { block: false, check: addHeaderProblem, parents: IN_LOCATION, decides: false },
  mp4: { block: false, check: args => (args.length === 0 ? null : 'takes no argument'), parents: IN_LOCATION, decides: false },
});

/**
 * Law 4 at the top level: only the renderer's outer `location ^~ <media URL>/` (unquoted, as it
 * writes it). `^~` keeps every site regex location off the media URL; nested locations then only
 * ever see URIs under it (nginx -t refuses a nested prefix location outside its parent).
 */
function outerLocationProblem(head: NginxToken, args: readonly NginxToken[]): string | null {
  const [modifier, uri, extra] = args;
  const shaped = head.text === 'location' && plain(modifier, /^\^~$/) && plain(uri, /\/$/) && extra === undefined;
  if (!shaped) {
    return "the include's top level holds only `location ^~ <media URL>/ { … }` (it is loaded inside the site's server{})";
  }
  return mediaUrlProblem((uri as NginxToken).text.slice(0, -1));
}

/** Law 4 for one statement and its enclosing block statement (undefined: the top level). */
function scopeProblem(head: NginxToken, rule: NginxDirective, args: readonly NginxToken[], enclosing: Enclosing): string | null {
  if (enclosing === undefined) return outerLocationProblem(head, args);
  const parent = enclosing[0]?.text ?? '';
  return rule.parents.includes(parent) ? null : `'${head.text}' is not accepted inside '${parent}' (only in: ${rule.parents.join(', ')})`;
}

/** Law 4 at a block's close: why a block that decided no content may not close, or null. */
function undecidedProblem(frame: OpenBlock): string | null {
  if (frame.decided) return null;
  return frame.words[0]?.text === 'if'
    ? 'an if block must end in a return (the renderers write `{ return 404; }`)'
    : 'a location must decide its content with an alias under MEDIA_ROOT or a return (without one nginx serves it from the site\'s inherited root)';
}

/** An open block: its statement's words, and whether a direct content decision (law 4) was met. */
interface OpenBlock {
  readonly words: readonly NginxToken[];
  decided: boolean;
}

/** What an unquoted word may hold besides `$`, `${name}` and a `\` pair: nothing nginx cuts or quotes on. */
const NGINX_WORD_CHAR = /^[A-Za-z0-9_./^~*+()|!=:?,[\]-]$/;
/** What a `\` may precede outside a quote: regex punctuation, never a separator (nginx keeps both bytes). */
const NGINX_ESCAPED = /^[.()|+*?^$[\]\\-]$/;
const NGINX_VARIABLE = /^\$\{[A-Za-z0-9_]+\}/;
const PRINTABLE = /^[\x20-\x7e]$/;

class NginxRefused {
  constructor(readonly refusal: DirectiveRefusal) {}
}

function lexRefuse(line: number, directive: string, why: string): never {
  throw new NginxRefused({ line, directive, why });
}

/** Where nginx ends a word, and the only thing that may follow a closing quote. */
function endsWord(ch: string | undefined): boolean {
  return ch === undefined || ch === ' ' || ch === '\t' || ch === '\n' || ch === ';' || ch === '{';
}

/** The length of the piece of an unquoted word at `i` (law 1), or a refusal. */
function wordPiece(text: string, i: number, line: number): number {
  const ch = text[i] as string;
  if (NGINX_WORD_CHAR.test(ch)) return 1;
  if (ch === '\\') {
    if (NGINX_ESCAPED.test(text[i + 1] ?? '')) return 2;
    lexRefuse(line, '(backslash)', 'a \\ outside a quote may only precede regex punctuation');
  }
  if (ch !== '$') lexRefuse(line, ch === '}' ? '}' : '(word)', `'${ch}' inside an unquoted word is not accepted`);
  if (text[i + 1] !== '{') return 1;
  const variable = NGINX_VARIABLE.exec(text.slice(i, i + 80));
  if (variable === null) lexRefuse(line, '(variable)', 'a ${ must be a whole ${name}');
  return variable[0].length;
}

/** An unquoted word from `start`: its end index. */
function unquotedEnd(text: string, start: number, line: number): number {
  let i = start;
  while (!endsWord(text[i])) i += wordPiece(text, i, line);
  return i;
}

/** A quoted word whose opening quote is at `start`: the index after its closing quote. */
function quotedEnd(text: string, start: number, line: number): number {
  const quote = text[start];
  let i = start + 1;
  while (text[i] !== quote) {
    if (text[i] === undefined) lexRefuse(line, '(quote)', 'unbalanced quote');
    if (text[i] === '\\') i++;
    if (!PRINTABLE.test(text[i] ?? '')) lexRefuse(line, '(quote)', 'a quoted value is printable ASCII on one line');
    i++;
  }
  if (!endsWord(text[i + 1])) lexRefuse(line, '(quote)', 'a closing quote must be followed by a blank, ; or {');
  return i + 1;
}

/**
 * ngx_conf_read_token's escapes (mirrors provision/init/parse/nginx.ts unescape): `\"`, `\'`, and
 * `\\` drop their backslash; `\t`, `\r`, `\n` become control bytes and are refused here (directives
 * stay single-line printable ASCII); any other `\x` keeps both characters so regex escapes stay intact.
 */
function unescapeNginxQuoted(raw: string, line: number): string {
  let out = '';
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i] as string;
    if (ch !== '\\') {
      out += ch;
      continue;
    }
    const next = raw[i + 1];
    if (next === undefined) lexRefuse(line, '(quote)', 'trailing backslash in quoted value');
    if (next === '"' || next === "'" || next === '\\') {
      out += next;
      i++;
    } else if (next === 't' || next === 'r' || next === 'n') {
      lexRefuse(line, '(quote)', 'a quoted value may not contain \\t, \\r, or \\n escape sequences');
    } else {
      out += `\\${next}`;
      i++;
    }
  }
  return out;
}

function nginxTokens(text: string): NginxToken[] {
  const tokens: NginxToken[] = [];
  let line = 1;
  let i = 0;
  while (i < text.length) {
    const ch = text[i] as string;
    if (ch === '\n') line++;
    if (ch === '\n' || ch === ' ' || ch === '\t') {
      i++;
    } else if (ch === '#') {
      while (i < text.length && text[i] !== '\n') i++;
    } else if (ch === '{' || ch === '}' || ch === ';') {
      tokens.push({ kind: ch, text: ch, line, quoted: false });
      i++;
    } else {
      const quoted = ch === '"' || ch === "'";
      const end = quoted ? quotedEnd(text, i, line) : unquotedEnd(text, i, line);
      const tokenText = quoted ? unescapeNginxQuoted(text.slice(i + 1, end - 1), line) : text.slice(i, end);
      tokens.push({ kind: 'word', text: tokenText, line, quoted });
      i = end;
    }
  }
  return tokens;
}

/** One statement (`words` closed by `closer`), judged against the list (laws 2 and 3). */
function statementProblem(
  words: readonly NginxToken[],
  closer: NginxToken,
  mediaRoot: string | null,
  enclosing: Enclosing,
): DirectiveRefusal | null {
  const [head, ...rest] = words;
  if (head === undefined) return { line: closer.line, directive: closer.text, why: 'empty statement' };
  const rule = nginxRule(head);
  if (rule === undefined) return { line: head.line, directive: head.text, why: 'not a directive the media include may carry' };
  if (rule.block !== (closer.kind === '{')) {
    return { line: head.line, directive: head.text, why: rule.block ? 'must open a block' : 'must not open a block' };
  }
  const why = rule.check(rest, mediaRoot, enclosing) ?? scopeProblem(head, rule, rest, enclosing);
  return why === null ? null : { line: head.line, directive: head.text, why };
}

/** The listed directive an UNQUOTED first word names (own properties only), or undefined. */
function nginxRule(head: NginxToken): NginxDirective | undefined {
  return head.quoted || !Object.hasOwn(NGINX_DIRECTIVES, head.text) ? undefined : NGINX_DIRECTIVES[head.text];
}

/** A `}`: closes the innermost block, which must have decided its content (law 4). */
function closeBlock(token: NginxToken, words: readonly NginxToken[], open: OpenBlock[]): DirectiveRefusal | null {
  const frame = words.length > 0 ? undefined : open.pop();
  if (frame === undefined) return { line: token.line, directive: '}', why: 'unbalanced block' };
  const why = undecidedProblem(frame);
  return why === null ? null : { line: token.line, directive: frame.words[0]?.text ?? '}', why };
}

function parseNginx(text: string, mediaRoot: string | null): DirectiveRefusal | null {
  const tokens = nginxTokens(text);
  /** The open blocks, innermost last (the alias law reads its enclosing location; law 4 its decision). */
  const open: OpenBlock[] = [];
  let words: NginxToken[] = [];
  for (const token of tokens) {
    if (token.kind === 'word') {
      words.push(token);
      continue;
    }
    const refused = token.kind === '}' ? closeBlock(token, words, open) : statementProblem(words, token, mediaRoot, open.at(-1)?.words);
    if (refused !== null) return refused;
    if (token.kind === '}') continue;
    markDecision(words, open);
    if (token.kind === '{') open.push({ words, decided: false });
    words = [];
  }
  if (words.length > 0) return { line: words[0]?.line ?? 0, directive: words[0]?.text ?? '', why: 'statement without ;' };
  return open.length === 0 ? null : { line: tokens.at(-1)?.line ?? 0, directive: '{', why: 'unclosed block' };
}

/** An accepted content decision (alias, return) decides the block it stands in. */
function markDecision(words: readonly NginxToken[], open: readonly OpenBlock[]): void {
  const head = words[0];
  const frame = open.at(-1);
  if (head !== undefined && frame !== undefined && nginxRule(head)?.decides === true) frame.decided = true;
}

function refuseNginx(text: string, mediaRoot: string | null): DirectiveRefusal | null {
  if (text.includes('\0')) return { line: 1, directive: '(NUL)', why: 'the include contains a NUL byte' };
  if (text.includes('\r')) return { line: 1, directive: '(CR)', why: 'the include contains a carriage return (the engine writes LF only)' };
  try {
    return parseNginx(text, mediaRoot);
  } catch (error) {
    if (error instanceof NginxRefused) return error.refusal;
    throw error;
  }
}

/** The first directive the include may not carry, or null when every one is allowed. */
export function refuseDirectives(server: RulesServer, text: string, mediaRoot: string | null): DirectiveRefusal | null {
  return server === 'apache' ? refuseApache(text, mediaRoot) : refuseNginx(text, mediaRoot);
}

/* ── the host-wide nginx media map (spec §13.3) ───────────────────────────────────── */

/**
 * THE HOST MAP GRAMMAR. nginx's http{}-level map defines `$dedalo_auth_key`,
 * `$dedalo_svg_disposition` and `$dedalo_svg_csp` ONCE per host, and ROOT loads it (the
 * root renderer src/rules/host_map_main.ts writes it, nginx's master parses it). So the
 * text an engine pushes (`rules.map`) is admitted only in the exact shape the engine's
 * buildNginxMap() renders (src/core/media/protection.ts): a leading comment block with ONE
 * `# config-hash:`, then exactly three `map` blocks with pinned sources and targets, the
 * pinned auth entry, one or more image-envelope prefixes of a fixed template, and the
 * quarantine entry and header values of ONE admitted pin set. No `include`, `hostnames`,
 * `volatile`, no other variable, no other value, no unquoted pattern: nothing that loads,
 * includes, logs or executes reaches root. Held to the engine by
 * test/unit/publication_host_rules_allowlist_tripwire.test.ts.
 */

/** One admitted set of the values the engine pins (svg_safety.ts), newest LAST, APPEND-ONLY. */
export interface NginxMapPins {
  /** The id a contribution carries (`pinsId`); never reused. */
  readonly id: string;
  /**
   * The contribution grammar this pin set needs. A renderer that does not know a higher one judges
   * it PER INSTANCE (RCY-258, host_map.ts judgeRead): only that instance's contribution is refused
   * (map_contribution_newer) and its previous entry is held; every sibling still renders.
   */
  readonly grammar: number;
  /** svgQuarantinePcre(). */
  readonly quarantine: string;
  /** SVG_QUARANTINE_DISPOSITION. */
  readonly disposition: string;
  /** SVG_ENVELOPE_CSP. */
  readonly envelopeCsp: string;
  /** SVG_QUARANTINE_CSP. */
  readonly quarantineCsp: string;
}

export const NGINX_MAP_PINS: readonly NginxMapPins[] = Object.freeze([
  Object.freeze({
    id: 'pins-1',
    grammar: 1,
    quarantine: '\\.(?:svg|xml|xsl|xslt)$',
    disposition: 'attachment',
    envelopeCsp:
      "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; script-src 'none'; form-action 'none'; base-uri 'none'",
    quarantineCsp: "default-src 'none'; sandbox",
  }),
]);

/** The highest contribution grammar this code reads (and renders). */
export const MAP_GRAMMAR: number = Math.max(...NGINX_MAP_PINS.map(pins => pins.grammar));

/** The auth cookie the first map reads (protection.ts MEDIA_AUTH_COOKIE) and its pinned entries. */
export const MAP_AUTH_COOKIE = 'dedalo_media_auth';
export const MAP_AUTH_PATTERN = '~^(?<h>[a-f0-9]{128})$';
export const MAP_AUTH_INVALID = '_invalid_';
/** The three blocks, in order: [source, target]. */
export const MAP_BLOCKS = Object.freeze([
  Object.freeze([`$cookie_${MAP_AUTH_COOKIE}`, '$dedalo_auth_key'] as const),
  Object.freeze(['$uri', '$dedalo_svg_disposition'] as const),
  Object.freeze(['$uri', '$dedalo_svg_csp'] as const),
]);

/** One envelope path segment as imageEnvelopePcre writes it: `.` escaped as `\.`, nothing else escaped. */
const ENVELOPE_SEGMENT = '((?:[A-Za-z0-9_-]|\\\\\\.)+)';
/** The image-envelope PCRE template (svg_safety.ts imageEnvelopePcre): ^/dedalo/<mediaDir>/<imageFolder>/…svg/…\.svg$ */
const ENVELOPE_TEMPLATE = new RegExp(
  `^\\^/dedalo/${ENVELOPE_SEGMENT}/${ENVELOPE_SEGMENT}/\\(\\?:\\[\\^/\\]\\+/\\)\\*svg/\\(\\?:\\[\\^/\\]\\+/\\)\\*\\[\\^/\\]\\+\\\\\\.svg\\$$`,
);
const SEGMENT_MAX = 64;

/** The two folder names of an image-envelope PCRE (envelopePcre's inverse), or null when it is not one. */
export function envelopeFolders(pattern: string): { readonly mediaDir: string; readonly imageFolder: string } | null {
  const match = ENVELOPE_TEMPLATE.exec(pattern);
  if (match === null) return null;
  const [mediaDir = '', imageFolder = ''] = match.slice(1).map(raw => raw.replace(/\\\./g, '.'));
  return { mediaDir, imageFolder };
}

/** Why `pattern` is not an image-envelope PCRE of the template, or null when it is. */
export function envelopeProblem(pattern: string): string | null {
  const folders = envelopeFolders(pattern);
  if (folders === null) return 'not the image-envelope pattern (^/dedalo/<media dir>/<image folder>/…svg/…\\.svg$)';
  for (const segment of [folders.mediaDir, folders.imageFolder]) {
    if (segment.length > SEGMENT_MAX) return `a segment longer than ${SEGMENT_MAX} characters`;
    if (segment === '.' || segment === '..') return "a '.' or '..' segment";
  }
  return null;
}

/** The PCRE of one envelope, written exactly as the engine writes it (for the renderer and the tests). */
export function envelopePcre(mediaDir: string, imageFolder: string): string {
  const escapeRegex = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return `^${escapeRegex(`/dedalo/${mediaDir}`)}/${escapeRegex(imageFolder)}/(?:[^/]+/)*svg/(?:[^/]+/)*[^/]+\\.svg$`;
}

const CONFIG_HASH_LINE = /^# config-hash: ([0-9a-f]{64})$/;

/**
 * The hash stamped in the text's LEADING comment block (consecutive `#` lines from line 1),
 * or null when there is none or more than one. A stamp further down is not a stamp: the
 * renderers write it on line 3, and accepting it anywhere would let one file carry a second,
 * contradicting claim. THE one definition: rules.apply (src/rules/apply.ts) re-exports it.
 */
export function stampedHash(text: string): string | null {
  const found: string[] = [];
  for (const line of text.split('\n')) {
    if (!line.startsWith('#')) break;
    const match = CONFIG_HASH_LINE.exec(line);
    if (match?.[1]) found.push(match[1]);
  }
  return found.length === 1 ? (found[0] ?? null) : null;
}

export interface ParsedNginxMap {
  readonly hash: string;
  /** The envelope PCREs, in file order (identical in the two SVG maps). */
  readonly envelopes: readonly string[];
  /** The NGINX_MAP_PINS id the quarantine entry and the header values match. */
  readonly pinsId: string;
}

interface MapLine {
  readonly line: number;
  readonly text: string;
}

const MAP_OPEN = /^map\s+(\S+)\s+(\S+)\s*\{$/;
const MAP_ENTRY = /^"([^"]*)"\s+("[^"]*"|\$h);$/;
const MAP_DEFAULT = /^default\s+("[^"]*");$/;

function firstWord(text: string): string {
  return text.split(/\s+/)[0] ?? text;
}

/** Each structural line of the body (comments and blank lines dropped), 1-based. */
function mapLines(text: string): MapLine[] {
  const out: MapLine[] = [];
  const lines = text.split('\n');
  for (let index = 0; index < lines.length; index++) {
    const trimmed = (lines[index] as string).trim();
    if (trimmed === '' || trimmed.startsWith('#')) continue;
    out.push({ line: index + 1, text: trimmed });
  }
  return out;
}

class MapRefused {
  constructor(readonly refusal: DirectiveRefusal) {}
}

function refuseAt(at: MapLine | undefined, why: string, fallbackLine: number): never {
  throw new MapRefused({ line: at?.line ?? fallbackLine, directive: at === undefined ? '(end)' : firstWord(at.text), why });
}

/** One `map <source> <target> {` … `}` block; returns its entries [pattern, value] and the default value. */
function readBlock(
  lines: readonly MapLine[],
  at: { i: number },
  source: string,
  target: string,
  lastLine: number,
): { entries: { line: MapLine; pattern: string; value: string }[]; fallback: string } {
  const open = lines[at.i];
  const head = open === undefined ? null : MAP_OPEN.exec(open.text);
  if (head === null) refuseAt(open, `expected 'map ${source} ${target} {'`, lastLine);
  if (head[1] !== source || head[2] !== target) refuseAt(open, `expected 'map ${source} ${target} {'`, lastLine);
  at.i++;
  const entries: { line: MapLine; pattern: string; value: string }[] = [];
  for (;;) {
    const current = lines[at.i];
    if (current === undefined) refuseAt(current, 'unclosed map block', lastLine);
    const fallback = MAP_DEFAULT.exec(current.text);
    if (fallback !== null) {
      at.i++;
      const close = lines[at.i];
      if (close?.text !== '}') refuseAt(close, "expected '}' after the default entry", lastLine);
      at.i++;
      return { entries, fallback: (fallback[1] as string).slice(1, -1) };
    }
    const entry = MAP_ENTRY.exec(current.text);
    if (entry === null) {
      refuseAt(current, 'not a map entry the host map may carry (a quoted "~pattern" and a quoted value)', lastLine);
    }
    const value = entry[2] as string;
    entries.push({ line: current, pattern: entry[1] as string, value: value === '$h' ? value : value.slice(1, -1) });
    at.i++;
  }
}

function pinsFor(quarantine: string, disposition: string): NginxMapPins | null {
  return NGINX_MAP_PINS.find(pins => pins.quarantine === quarantine && pins.disposition === disposition) ?? null;
}

function parseMapBody(text: string): ParsedNginxMap {
  const lastLine = text.split('\n').length;
  const hash = stampedHash(text);
  if (hash === null) {
    throw new MapRefused({
      line: 1,
      directive: '# config-hash',
      why: 'the map must carry exactly one `# config-hash: <64 hex>` line in its leading comment block',
    });
  }
  const lines = mapLines(text);
  const at = { i: 0 };
  const [authSource, authTarget] = MAP_BLOCKS[0] as readonly [string, string];
  const auth = readBlock(lines, at, authSource, authTarget, lastLine);
  const [only, extra] = auth.entries;
  if (only === undefined || extra !== undefined || only.pattern !== MAP_AUTH_PATTERN || only.value !== '$h') {
    refuseAt(extra?.line ?? only?.line, `the auth map takes exactly '"${MAP_AUTH_PATTERN}"  $h;'`, lastLine);
  }
  if (auth.fallback !== MAP_AUTH_INVALID) refuseAt(lines[at.i - 2], `the auth map's default is "${MAP_AUTH_INVALID}"`, lastLine);

  const [dispSource, dispTarget] = MAP_BLOCKS[1] as readonly [string, string];
  const disposition = readBlock(lines, at, dispSource, dispTarget, lastLine);
  const quarantine = disposition.entries.at(-1);
  const envelopes = disposition.entries.slice(0, -1);
  if (quarantine === undefined || envelopes.length === 0) {
    refuseAt(quarantine?.line ?? lines[at.i - 1], 'the SVG maps take one or more envelope entries, then the quarantine entry', lastLine);
  }
  const pins = pinsFor(quarantine.pattern.replace(/^~\*?/, ''), quarantine.value);
  if (!quarantine.pattern.startsWith('~') || pins === null) {
    refuseAt(quarantine.line, 'the quarantine entry is not an admitted pin set (NGINX_MAP_PINS)', lastLine);
  }
  const seen = new Set<string>();
  for (const entry of envelopes) {
    const body = entry.pattern.startsWith('~*') ? entry.pattern.slice(2) : entry.pattern.startsWith('~') ? entry.pattern.slice(1) : null;
    const problem = body !== null ? envelopeProblem(body) : 'not a ~regex';
    if (problem !== null) refuseAt(entry.line, `envelope entry: ${problem}`, lastLine);
    if (entry.value !== '') refuseAt(entry.line, 'an envelope entry\'s disposition value is ""', lastLine);
    if (seen.has(entry.pattern)) refuseAt(entry.line, 'a duplicate envelope entry', lastLine);
    seen.add(entry.pattern);
  }
  if (disposition.fallback !== '') refuseAt(lines[at.i - 2], 'the disposition default is ""', lastLine);

  const [cspSource, cspTarget] = MAP_BLOCKS[2] as readonly [string, string];
  const csp = readBlock(lines, at, cspSource, cspTarget, lastLine);
  if (csp.entries.length !== disposition.entries.length) {
    refuseAt(csp.entries[0]?.line ?? lines[at.i - 1], 'the CSP map must carry the same entries as the disposition map', lastLine);
  }
  for (let index = 0; index < csp.entries.length; index++) {
    const entry = csp.entries[index] as (typeof csp.entries)[number];
    const twin = disposition.entries[index] as (typeof csp.entries)[number];
    if (entry.pattern !== twin.pattern) {
      refuseAt(entry.line, 'the CSP map must list the same patterns in the same order as the disposition map', lastLine);
    }
    const want = index === csp.entries.length - 1 ? pins.quarantineCsp : pins.envelopeCsp;
    if (entry.value !== want) refuseAt(entry.line, `an unpinned CSP value (pin set ${pins.id})`, lastLine);
  }
  if (csp.fallback !== '') refuseAt(lines[at.i - 2], 'the CSP default is ""', lastLine);
  const trailing = lines[at.i];
  if (trailing !== undefined) refuseAt(trailing, 'nothing may follow the three map blocks', lastLine);
  return Object.freeze({ hash, envelopes: Object.freeze(envelopes.map(entry => entry.pattern.replace(/^~\*?/, ''))), pinsId: pins.id });
}

/** The map, or the first line it may not carry. Imports nothing (root's renderer re-validates with it). */
export function parseNginxMap(text: string): ParsedNginxMap | DirectiveRefusal {
  if (text.includes('\0')) return { line: 1, directive: '(NUL)', why: 'the map contains a NUL byte' };
  if (text.includes('\r')) return { line: 1, directive: '(CR)', why: 'the map contains a carriage return (the engine writes LF only)' };
  try {
    return parseMapBody(text);
  } catch (error) {
    if (error instanceof MapRefused) return error.refusal;
    throw error;
  }
}

export function isMapRefusal(value: ParsedNginxMap | DirectiveRefusal): value is DirectiveRefusal {
  return 'why' in value;
}

/* ── the contribution (spec §13.3) ─────────────────────────────────────────────────── */

/** What an agent writes to `contrib/<instance>.json` and root re-validates: EXACTLY one envelope. */
export interface MapContribution {
  readonly v: 1;
  readonly grammar: number;
  readonly instance: string;
  readonly hash: string;
  readonly envelope: string;
  readonly pinsId: string;
}

export const CONTRIBUTION_INSTANCE = /^[a-z][a-z0-9_]{1,31}$/;
/** The root-seeded contribution (init's nginx_map_seed, §5.10): root-owned, used only while no real one exists. */
export const SEED_CONTRIBUTION = '_seed';
const HEX64 = /^[0-9a-f]{64}$/;

export function pinsById(id: string): NginxMapPins | null {
  return NGINX_MAP_PINS.find(pins => pins.id === id) ?? null;
}

/** The contribution a parsed push makes, or why it is none (a push carries exactly one envelope). */
export function contributionOf(parsed: ParsedNginxMap, instance: string): MapContribution | string {
  if (parsed.envelopes.length !== 1) return 'a contribution carries one envelope';
  const pins = pinsById(parsed.pinsId);
  if (pins === null) return 'an unknown pin set';
  return Object.freeze({
    v: 1,
    grammar: pins.grammar,
    instance,
    hash: parsed.hash,
    envelope: parsed.envelopes[0] as string,
    pinsId: pins.id,
  });
}

export type ContributionVerdict =
  | { readonly ok: true; readonly contribution: MapContribution }
  /**
   * A grammar or pin set this code does not know. NOT a whole-render refusal (that was the
   * RCX-265/RCY-258 freeze): root's renderer (host_map.ts judgeRead) refuses only THIS instance
   * (map_contribution_newer) and keeps serving its previous entry, so one contribution can never
   * blank its siblings' envelopes.
   */
  | { readonly ok: false; readonly newer: true; readonly grammar: number; readonly pinsId: string }
  | { readonly ok: false; readonly newer: false; readonly why: string };

const CONTRIBUTION_KEYS = ['envelope', 'grammar', 'hash', 'instance', 'pinsId', 'v'];

/**
 * Root's re-validation of one contribution file's JSON, named `<name>.json`. A newer grammar
 * is judged BEFORE the shape (a newer grammar may carry a shape this code cannot read).
 */
export function judgeContribution(value: unknown, name: string): ContributionVerdict {
  const bad = (why: string): ContributionVerdict => ({ ok: false, newer: false, why });
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return bad('not a JSON object');
  const record = value as Record<string, unknown>;
  const { grammar, pinsId } = record;
  if (!Number.isSafeInteger(grammar) || (grammar as number) < 1) return bad('grammar is not a positive integer');
  if (typeof pinsId !== 'string' || !/^[a-z0-9-]{1,32}$/.test(pinsId)) return bad('pinsId is malformed');
  const pins = pinsById(pinsId);
  if ((grammar as number) > MAP_GRAMMAR || pins === null) {
    return { ok: false, newer: true, grammar: grammar as number, pinsId };
  }
  if (Object.keys(record).sort().join(',') !== CONTRIBUTION_KEYS.join(',')) return bad('unexpected or missing keys');
  if (record.v !== 1) return bad('v is not 1');
  if (record.instance !== name) return bad('instance does not name its own file');
  if (pins.grammar !== grammar) return bad('grammar does not match its pin set');
  if (typeof record.hash !== 'string' || !HEX64.test(record.hash)) return bad('hash is not 64 lowercase hex');
  if (typeof record.envelope !== 'string') return bad('envelope is not a string');
  const problem = envelopeProblem(record.envelope);
  if (problem !== null) return bad(`envelope: ${problem}`);
  return {
    ok: true,
    contribution: Object.freeze({
      v: 1,
      grammar: grammar as number,
      instance: name,
      hash: record.hash,
      envelope: record.envelope,
      pinsId,
    }),
  };
}
