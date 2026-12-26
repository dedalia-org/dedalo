/**
 * THE REPORT (spec §1.2 TTY, §4.1) — what `provision init` prints before it acts: three lists,
 * rendered WHOLE before the first journal `begin`:
 *   1. already right — nothing to do;
 *   2. will change   — the exact commands and the (redacted) diffs;
 *   3. needs your decision — one block per item: its title, why it matters, its facts, and its
 *      options NUMBERED, each with what choosing it does, the recommended one marked (item_rules.ts
 *      holds that every decision carries them). The item's id appears ONCE, in the `--decide`
 *      hint: the only place an operator needs it (clarity plan §3.4);
 *   4. needs your action — the decisions whose every option is `manual` (decision_class.ts
 *      `needs_action`): init can do nothing about them, so they are not asked; their facts and
 *      commands are what the operator does. Printed only when there is one, and only for a run on
 *      a terminal: `needs_action` is applied on interactive runs only (decision_class.ts — `--yes`
 *      resolves no decision), so WITHOUT a terminal they stay in list 3, open decisions answered
 *      by `--decide <id>=<manual option>`, exactly as run.ts then refuses them. Before (review
 *      lane A) list 4 said "they are not asked" and the --yes refusal said "need your decision".
 * Then, after acting, the outcomes, what is still to do, and the "needs your action" summary with
 * the re-run command (renderNeedsAction).
 *
 * THE OUTPUT LAW (spec §1.2, §8 row Output): every line init prints passes
 *   redactLine (on text that came from an operator file: diffs and facts at print, an operator
 *   line an item carries as a command where it is built — operatorText, the one door) → sanitizeLine → the
 *   cli.ts `guarded` sink (the caller's). redactLine replaces the VALUE of every directive that
 *   can carry a credential (SetEnv/PassEnv/SetEnvIf, env[...], php_value/php_admin_value with a
 *   credential-shaped key, EVERY `*_param` value (fastcgi_/uwsgi_/scgi_param…), `*_set_header`/
 *   RequestHeader/Header naming Authorization, Cookie or a credential-shaped header, systemd
 *   Environment=, a directive named like a password, secret or token (AuthLDAPBindPassword), any
 *   KEY/TOKEN/SECRET/PASS assignment, the value a credential-shaped name is compared with in a
 *   condition: credentialComparisons) and — THE CLASS, whatever the directive is called (RCZ-191:
 *   Apache `Define`, nginx `set`…) — every `<directive> <credential-shaped NAME or $var> <value>`,
 *   plus the password of any URL userinfo (`//user:pass@`, ProxyPass/proxy_pass targets) with
 *   REDACTED, which is short on purpose: the
 *   guard refuses a credential-shaped assignment of 8 characters or more, and the placeholder
 *   must never trip it. sanitizeLine strips C0/C1 controls (`\n` aside) and ESC sequences
 *   (CSI, OSC — OSC 52 writes the clipboard —, DCS, single-character escapes), so an operator
 *   file, a child's output or a log line cannot drive the terminal.
 *
 * PURE, ZERO-DEPENDENCY (tests/provision_zero_dep.test.ts): node: builtins, ./types and ./decision_class only.
 */
import { classifyDecision } from './decision_class';
import { helpLine } from './help';
import type { Item } from './types';

/** What a redacted value becomes. Three characters: below the guard's 8-character secret floor. */
export const REDACTED = '***';

/* ── sanitize ─────────────────────────────────────────────────────────────────────── */

/** ESC sequences: CSI (`ESC [ … final`), OSC/DCS/APC/PM/SOS (`ESC ] … BEL|ST`), and two-byte escapes. */
const ESCAPE_SEQUENCES = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b[\]PX^_][\s\S]*?(?:\x07|\x1b\\|$)|\x1b[ -/]*[0-~]?/g;
/** C0 controls except `\n`, DEL, and the C1 range (U+0080–U+009F, which includes the 8-bit CSI/OSC introducers). */
const CONTROLS = /[\x00-\x09\x0b-\x1f\x7f\x80-\x9f]/g;

/**
 * One line made inert for a terminal: ESC sequences removed first (their parameters with them),
 * a tab becomes one space (a vhost indents with tabs; gluing words would misreport a diff), then
 * every other control is removed.
 */
export function sanitizeLine(line: string): string {
  return line.replace(ESCAPE_SEQUENCES, '').replace(/\t/g, ' ').replace(CONTROLS, '');
}

/* ── redact ───────────────────────────────────────────────────────────────────────── */

/** A name that may hold a credential. */
export const CREDENTIAL_NAME = /(KEY|TOKEN|SECRET|PASS|PWD|[_.-]PW(?![A-Za-z0-9])|AUTH|COOKIE|CREDENTIAL)/i;
/** A header that carries a credential: Authorization, Cookie, or any credential-shaped name. */
const CREDENTIAL_HEADER = /^(Proxy-)?Authorization$|^(Set-)?Cookie$|KEY|TOKEN|SECRET|PASS|AUTH|CREDENTIAL/i;
/**
 * A directive valued after whitespace whose name says it is a credential: Apache's CamelCase,
 * the credential word after a prefix (AuthLDAPBindPassword). Never ProxyPass (a URL), never a
 * sentence that starts with the word ("passwd and group come from local files").
 */
const CREDENTIAL_DIRECTIVE = /^[A-Z][A-Za-z0-9]*[a-z0-9](Password|Passwd|PassPhrase|Secret|Token|Credential)/;

/**
 * A directive's second word that names a credential (RCZ-191, the class rule): credential-shaped
 * (CREDENTIAL_NAME) AND identifier-shaped — an nginx variable (`$db_password`, `${token}`), a name
 * with an underscore (DB_PASSWORD), an ALL-CAPS one (APIKEY), a hyphenated header (X-Api-Key) or
 * Authorization / Cookie. A lowercase prose word ("the key file") is none of those. cli.ts's
 * guard (secretShapedDirective) uses THIS test for the same class: one name rule, both doors.
 */
export function credentialArgument(name: string): boolean {
  if (!CREDENTIAL_NAME.test(name)) return false;
  return (
    /^\$\{?[A-Za-z_][A-Za-z0-9_]*\}?$/.test(name) ||
    /^[A-Za-z0-9]*_[A-Za-z0-9_]*$/.test(name) ||
    /^[A-Z][A-Z0-9]+$/.test(name) ||
    /^[A-Za-z0-9]+(?:-[A-Za-z0-9]+)+$/.test(name) ||
    /^(?:Proxy-)?Authorization$|^(?:Set-)?Cookie$/i.test(name)
  );
}

/**
 * A directive whose OWN name is the credential (RDA-820): Apache's CamelCase after a prefix
 * (AuthLDAPBindPassword, SessionCryptoPassphrase, SSLPassPhrase…), nginx's snake_case
 * (secure_link_secret), and the two whose name does not say it (RDA-1551). cli.ts's guard uses THIS test too.
 */
export function credentialDirective(name: string): boolean {
  return /^(?:AuthBasicFake|secure_link_md5)$/.test(name) || /^[A-Z][A-Za-z0-9]*[a-z0-9](Password|Passwd|Pass[Pp]hrase|Secret|Token|Credential)$/.test(name) || /^[a-z][a-z0-9_]*_(password|passwd|passphrase|secret|token)$/.test(name);
}

/** A directive's word without the ONE pair of matching quotes both servers accept around any argument (RDA-453). */
export function bareWord(word: string): string {
  return /^(["']).*\1$/.test(word) && word.length > 1 ? word.slice(1, -1) : word;
}

/** A quoted argument, escapes read as both servers read them: `\"` does not end it (RDA-538). */
const QUOTED = `"(?:\\\\.|[^"\\\\])*"|'(?:\\\\.|[^'\\\\])*'`;

/** What a condition tests: nginx `$name`, Apache `%{HTTP:Name}` / `%{NAME}` or `req('Name')`. */
const TESTED = `(?:\\$\\{?([A-Za-z_][A-Za-z0-9_]*)\\}?|%\\{(?:[A-Za-z]+:)?([A-Za-z0-9_-]+)\\}|\\b[a-z_]+\\(\\s*["']([A-Za-z0-9_-]+)["']\\s*\\))`;
/** Both servers' comparison operators, Apache's word forms included. */
const COMPARES = `(?:!?(?:=~|~\\*?|==?)|-(?:eq|ne|strmatch|strcmatch|fnmatch)\\b|(?:eq|ne)\\b)`;
/** What it is compared with, to the end of the word (a condition's closing `)` is not of it). */
const COMPARED = `(${QUOTED}|[^\\s"']+?(?=\\)?(?:["'\\s]|$)))`;
const COMPARISON = new RegExp(`${TESTED}["']?\\s*["']?${COMPARES}\\s*${COMPARED}`, 'g');
/** mod_rewrite's own form: the pattern stands next to what it tests, with no operator. */
const REWRITE_CONDITION = new RegExp(`${TESTED}["']?\\s+${COMPARED}`, 'g');

/** A condition written the other way round (RDA-1551): `<If "'v' == %{HTTP:X-Api-Key}">`. Read only inside a condition: `DB=$token` is no comparison. */
const CONDITION = /<(?:Else)?If\b|\bif\s*\(|\bexpr\b/i;
const REVERSED = new RegExp(`(${QUOTED}|[^\\s"'(]+)\\s*${COMPARES}\\s*["']?${TESTED}`, 'g');

/** Only variable references (`$name`, `${name}`, `%{HTTP:Name}`, several in a row): names, never a value. */
export function variablesOnly(value: string): boolean {
  return /^(?:\$\{?[A-Za-z_][A-Za-z0-9_]*\}?|%\{[A-Za-z0-9:_-]+\})+$/.test(value);
}

/**
 * Only Apache's own `%{…}` references. Where no nginx directive reads the value, a word that starts with
 * `$` may be the credential itself: `DB_PASSWORD=$ecret1234` in an env file is that literal.
 */
export function apacheReferencesOnly(value: string): boolean {
  return /^(?:%\{[A-Za-z0-9:_-]+\})+$/.test(value);
}

export interface CredentialComparison {
  readonly name: string;
  readonly value: string;
  /** Where `value` starts in the line. */
  readonly at: number;
}

/**
 * THE COMPARISONS (RDA-820): a credential-shaped name tested against a value, `if ($http_x_api_key != "…")`,
 * `RewriteCond %{HTTP:X-Api-Key} !=…`. ONE reading for redactLine and cli.ts's guard. An empty value tells nothing.
 */
export function credentialComparisons(line: string, pattern = COMPARISON): CredentialComparison[] {
  const forward = [...line.matchAll(pattern)].map(match => ({ name: match[1] ?? match[2] ?? match[3] ?? '', value: match[4] ?? '', at: match.index + match[0].length - (match[4] ?? '').length }));
  const reversed = !CONDITION.test(line)
    ? []
    : [...line.matchAll(REVERSED)].map(match => ({ name: match[2] ?? match[3] ?? match[4] ?? '', value: match[1] ?? '', at: match.index })).filter(({ value }) => !variablesOnly(value) && !apacheReferencesOnly(bareWord(value)));
  return [...forward, ...reversed].filter(({ name, value }) => CREDENTIAL_NAME.test(name) && bareWord(value) !== '').sort((a, b) => a.at - b.at);
}

function redactComparisons(line: string): string {
  const compared = credentialComparisons(line, /\bRewriteCond\s/i.test(line) ? REWRITE_CONDITION : COMPARISON);
  return compared.reduceRight((text, { at, value }) => `${text.slice(0, at)}${REDACTED}${text.slice(at + value.length)}`, line);
}

/**
 * Quote-aware tokenizer for systemd `Environment=` lines (SEC7-198).
 * Respects outer double/single quotes and backslash escapes inside double quotes,
 * redacting everything after the first `=` of every `NAME=...` assignment token.
 */
function redactEnvironmentAssignments(assignments: string): string {
  const out: string[] = [];
  let i = 0;
  const n = assignments.length;
  while (i < n) {
    while (i < n && /\s/.test(assignments[i]!)) {
      out.push(assignments[i]!);
      i++;
    }
    if (i >= n) break;
    const ch = assignments[i]!;
    if (ch === '"' || ch === "'") {
      const quote = ch;
      let j = i + 1;
      let body = '';
      while (j < n) {
        const c = assignments[j]!;
        if (quote === '"' && c === '\\' && j + 1 < n) {
          body += c + assignments[j + 1]!;
          j += 2;
          continue;
        }
        if (c === quote) break;
        body += c;
        j++;
      }
      const eqIdx = body.indexOf('=');
      if (eqIdx > 0 && /^[A-Za-z_][A-Za-z0-9_]*$/.test(body.slice(0, eqIdx))) {
        const closeQuote = j < n && assignments[j] === quote ? quote : '';
        out.push(`${quote}${body.slice(0, eqIdx)}=${REDACTED}${closeQuote}`);
      } else {
        out.push(assignments.slice(i, j < n ? j + 1 : n));
      }
      i = j < n ? j + 1 : n;
    } else {
      let j = i;
      while (j < n && !/\s/.test(assignments[j]!)) {
        j++;
      }
      const token = assignments.slice(i, j);
      const eqIdx = token.indexOf('=');
      if (eqIdx > 0 && /^[A-Za-z_][A-Za-z0-9_]*$/.test(token.slice(0, eqIdx))) {
        out.push(`${token.slice(0, eqIdx)}=${REDACTED}`);
      } else {
        out.push(token);
      }
      i = j;
    }
  }
  return out.join('');
}

/** `"Name: value"` as one quoted argument (its closing quote may be missing at the end of a line). */
export const QUOTED_HEADER = /(["'])([A-Za-z0-9_-]+)(\s*:\s*)((?:\\.|(?!\1)[^\\])+)(\1|$)/g;

interface Rule {
  readonly pattern: RegExp;
  readonly replace: (...groups: string[]) => string;
}

/**
 * The redaction rules, applied in order to one line. Each keeps the directive and its NAME (an
 * operator recognises the line) and replaces only the value. Patterns are unanchored on the left
 * so a unified-diff prefix (`+`, `-`, ` `) or indentation never hides a line.
 */
const RULES: readonly Rule[] = Object.freeze([
  // Apache: SetEnv NAME value / PassEnv NAME… / SetEnvIf attr regex env[=value]…
  { pattern: /\b(SetEnv)(\s+)(\S+)(\s+)(.+)$/i, replace: (_m, d, s1, name, s2) => `${d}${s1}${name}${s2}${REDACTED}` },
  { pattern: /\b(SetEnvIf(?:NoCase)?|PassEnv)(\s+)(.+)$/i, replace: (_m, d, s1) => `${d}${s1}${REDACTED}` },
  // PHP-FPM pools: env[NAME] = value
  { pattern: /\b(env\[[^\]\r\n]*\])(\s*=\s*)(.*)$/i, replace: (_m, key, eq) => `${key}${eq}${REDACTED}` },
  // php_value / php_admin_value / php_flag … with a credential-shaped key (FPM `[key] = v` or Apache `key v`).
  {
    pattern: /\b(php_(?:admin_)?(?:value|flag))(\[[^\]\r\n]*\]\s*=\s*|\s+\S+\s+)(.+)$/i,
    replace: (m, d, key) => (CREDENTIAL_NAME.test(key) ? `${d}${key}${REDACTED}` : m),
  },
  // nginx: every `*_param` value — fastcgi_param, uwsgi_param, scgi_param… (they carry DB
  // credentials in hand-written vhosts, whatever the upstream protocol; RCZ-191).
  { pattern: /\b([a-z][a-z0-9]*_param)(\s+)(\S+)(\s+)([^;]*)(;?.*)$/i, replace: (_m, d, s1, name, s2, _v, tail) => `${d}${s1}${name}${s2}${REDACTED}${tail.startsWith(';') ? ';' : ''}` },
  // `*_set_header` (proxy_/grpc_…) / RequestHeader / Header naming Authorization, Cookie, or any
  // credential-shaped header (X-Api-Key, X-Auth-Token…). `\b` sits before the WHOLE directive:
  // `grpc_set_header` has no word boundary before `header` (RCZ-191).
  {
    pattern: /\b([a-z][a-z0-9]*_set_header|RequestHeader|Header)(\s+(?:(?:set|append|add|merge|setifempty|edit\*?|always|onsuccess)\s+)*)("[A-Za-z0-9_-]+"|'[A-Za-z0-9_-]+'|[A-Za-z0-9_-]+)(\s+)(.+)$/i,
    replace: (m, d, mid, name, s) => (CREDENTIAL_HEADER.test(bareWord(name)) ? `${d}${mid}${name}${s}${REDACTED}` : m),
  },
  // A whole header in ONE quoted argument (`more_set_input_headers "Authorization: Basic v"`): to its closing quote.
  {
    pattern: QUOTED_HEADER,
    replace: (m, q, name, sep, _v, close) => (CREDENTIAL_HEADER.test(name) ? `${q}${name}${sep}${REDACTED}${close}` : m),
  },
  // systemd: Environment=NAME=value… — SEC7-198: quote-aware tokenizer handling outer
  // double/single quotes wrapping NAME=value (including spaces and escaped quotes).
  {
    pattern: /\b(Environment)(\s*=\s*)(.+)$/,
    replace: (_m, d, eq, assignments) => `${d}${eq}${redactEnvironmentAssignments(assignments)}`,
  },
  // A directive whose NAME holds a password, secret or token, valued after whitespace (Apache's
  // AuthLDAPBindPassword, SSLPassPhrase…). Not `ProxyPass` (a URL): PASS alone is not enough here.
  {
    pattern: /^([+\- ]?\s*)([A-Za-z_][A-Za-z0-9_]*)(\s+)(\S.*)$/,
    replace: (m, lead, name, s) => (credentialDirective(name) || CREDENTIAL_DIRECTIVE.test(name) ? `${lead}${name}${s}${REDACTED}` : m),
  },
  // URL userinfo anywhere (RCZ-191 / SEC7-198): any scheme://user:pass@host or scheme://token@host.
  { pattern: /(\/\/)([^\s/@:]*):([^\s/@]+)@/g, replace: (_m, slashes, user) => `${slashes}${user}:${REDACTED}@` },
  { pattern: /\b([A-Za-z][A-Za-z0-9+.-]*:\/\/)([^\s/@:]+)@/gi, replace: (_m, scheme) => `${scheme}${REDACTED}@` },
]);

/**
 * Any KEY/TOKEN/SECRET/PASS-shaped name assigned with '=' or ':' (shell, env files, JSON, define()).
 * Sticky, tried at the start of every run of name characters (`.password=`, `1_PASSWORD=` too) and again
 * after each sign (RDA-1585): a name that is no credential never swallows the one after its sign
 * (`[E=DB_PASSWORD:v]`, `http://h/y?api_key=v`).
 */
const ASSIGNMENT = /(?<![A-Za-z0-9_.-])([A-Za-z0-9_.-]+)(["']?\s*[=:]\s*|['"]\s*,\s*)("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s,;)]+)/y;

function redactAssignments(line: string): string {
  let out = '';
  let at = 0;
  while (at < line.length) {
    ASSIGNMENT.lastIndex = at;
    const match = ASSIGNMENT.exec(line);
    if (match === null) {
      out += line[at];
      at += 1;
      continue;
    }
    const [whole, name = '', sign = '', value = ''] = match;
    const secret = CREDENTIAL_NAME.test(name) && !apacheReferencesOnly(value.replace(/\]$/, ''));
    out += secret ? `${name}${sign}${REDACTED}` : `${name}${sign}`;
    at += secret ? whole.length : name.length + sign.length;
  }
  return out;
}

/**
 * THE CLASS (RCZ-191): `<directive> <NAME or $var> <value>` at a word start (line start, blank, `;`
 * or `{` before it), whatever the directive is called — Apache `Define DB_PASSWORD v`, nginx
 * `set $db_password v` (to the `;`), a module's own directive. Sticky (`y`): tried at EVERY position, so a
 * non-credential triple (`location /x/ { set …`) never swallows the statement after it.
 * The value runs to the end of its statement (`;` or end of line), quoted or not.
 * A unified diff's `+` / `-` in the first column is no part of the line, and hides nothing (RDA-538).
 */
const DIRECTIVE_ARGUMENT = new RegExp(`(?<=^[+\\-]?|[\\s;{])([A-Za-z_][A-Za-z0-9_]*)(\\s+)(\\S+)(\\s+)(${QUOTED}|[^\\s;]+(?:[ \\t]+[^\\s;]+)*)`, 'y');

/** Every DIRECTIVE_ARGUMENT whose NAME is a credentialArgument, its value replaced by REDACTED. */
function redactDirectiveArguments(line: string): string {
  let out = '';
  let at = 0;
  while (at < line.length) {
    DIRECTIVE_ARGUMENT.lastIndex = at;
    const match = DIRECTIVE_ARGUMENT.exec(line);
    if (match !== null && credentialArgument(bareWord(match[3] ?? ''))) {
      out += `${match[1]}${match[2]}${match[3]}${match[4]}${REDACTED}`;
      at += match[0].length;
      continue;
    }
    out += line[at];
    at += 1;
  }
  return out;
}

/** One line with every credential-carrying value replaced by REDACTED (spec §1.2). */
export function redactLine(line: string): string {
  let out = redactComparisons(line);
  for (const rule of RULES) out = out.replace(rule.pattern, rule.replace as (substring: string, ...args: string[]) => string);
  return redactDirectiveArguments(redactAssignments(out));
}

/* ── the three lists ──────────────────────────────────────────────────────────────── */

export interface RenderOptions {
  /** The answers already given (`--decide` and typed): shown beside their decision. */
  readonly answers?: ReadonlyMap<string, string>;
  /**
   * The run has a terminal (run.ts: the prompter's, not `--dry-run`'s — a dry run on a terminal
   * previews the interactive run). Required: whether a manual-only decision is "needs your action"
   * (list 4) or an open decision (list 3) depends on it, so no caller may leave it implicit.
   */
  readonly interactive: boolean;
}

/**
 * THE ONE DOOR for text that came from an operator file or a host fact: redacted, then sanitized.
 * Facts and diffs pass it here, at print; a line of an operator file that an item carries as a
 * COMMAND (compare.ts web.manual_lines: `remove line N: <the line>`) passes it where the item is
 * built — init's own commands do not (redactLine would mangle prose such as "the token: read it
 * here"), so a command never passes it twice and never not at all (RCY-371).
 */
export function operatorText(text: string): string {
  return sanitizeLine(redactLine(text));
}

const factLine = operatorText;

function bullet(prefix: string, text: string): string[] {
  return factLine(text)
    .split('\n')
    .map((line, index) => `${index === 0 ? prefix : ' '.repeat(prefix.length)}${line}`);
}

/** The flags of an item in the operator's words (never the field names). */
function flagWords(item: Item): string[] {
  return [
    item.blocking ? 'nothing is changed until this is settled' : null,
    item.optional ? 'optional' : null,
    item.hostWide ? 'affects every site on this server' : null,
    item.operatorFile ? 'changes a file of yours' : null,
  ].filter((flag): flag is string => flag !== null);
}

/** The words that mark the recommended option, in the report and at the prompt. */
export const RECOMMENDED_MARK = 'recommended';
/** Beside an option whose choice is confirmed by typing (decision_class.ts isTypedOption). */
export const TYPED_MARK = 'asks you to type yes';

/**
 * A decision as the operator reads it, in the report and at the prompt (tty.ts) — ONE rendering,
 * so the two cannot drift: why it matters, then the options numbered from 1, each with its marks
 * and, under it, what choosing it does; then why init recommends none, when it does not.
 */
export function decisionLines(item: Item, indent: string, answered?: string, shown: readonly string[] = []): string[] {
  const lines: string[] = [];
  if (item.why !== undefined) lines.push(...bullet(`${indent}Why: `, item.why));
  // What the decision shows (itemShownLines), before the options that call it "shown above": the
  // prompt passes it (C11 S3#5); the report printed it under the title already.
  lines.push(...shown);
  (item.options ?? []).forEach((option, index) => {
    const marks = [
      option.id === item.defaultOption ? RECOMMENDED_MARK : null,
      option.confirm === 'typed' ? TYPED_MARK : null,
      option.id === answered ? 'your answer' : null,
    ].filter(Boolean);
    lines.push(`${indent}${index + 1}) ${sanitizeLine(option.label)}${marks.length > 0 ? ` (${marks.join(', ')})` : ''}`);
    lines.push(...bullet(`${indent}     `, option.effect));
  });
  if (item.noRecommendation !== undefined) lines.push(...bullet(`${indent}No option is recommended: `, item.noRecommendation));
  return lines;
}

/** The one line that names an item's id: how to answer it without being asked. */
export function decideHint(item: Item): string {
  const ids = (item.options ?? []).map(option => option.id);
  return `to answer it without being asked: --decide ${item.id}=${ids.length === 1 ? ids[0] : `<${ids.join(' | ')}>`}`;
}

/**
 * What an item SHOWS with it — its commands and the diff of the file it edits — the lines its
 * options call "shown above". ONE source for the report and the census (`--questions`, C10 S2 F5:
 * the census said "the two lines shown above" and showed none).
 */
export function itemShownLines(item: Item): string[] {
  const lines = item.commands.map(command => `      $ ${sanitizeLine(command)}`);
  if (item.diff !== undefined) {
    lines.push(`      diff ${sanitizeLine(item.diff.path)}:`);
    for (const line of item.diff.unified.replace(/\n$/, '').split('\n')) lines.push(`        ${factLine(line)}`);
  }
  return lines;
}

function itemLines(item: Item, answers: ReadonlyMap<string, string>): string[] {
  const lines: string[] = [];
  const flags = flagWords(item);
  const decision = item.list === 'decision' && item.options !== undefined;
  // A decision is headed by its title alone; lists 1 and 2 keep the id as their reference tag (the
  // outcome lines and the journal name the same id).
  lines.push(`  ${decision ? '' : `[${item.id}] `}${sanitizeLine(item.title)}${flags.length > 0 ? ` (${flags.join('; ')})` : ''}`);
  for (const fact of item.facts) lines.push(...bullet('      - ', fact));
  lines.push(...itemShownLines(item));
  if (decision) {
    const { kind, enter } = classifyDecision(item);
    if (kind === 'needs_action') {
      // Nothing to choose: why it matters, then what to do. Without a terminal it stays an open
      // decision (run.ts), so the hint says how a script acknowledges it.
      if (item.why !== undefined) lines.push(...bullet('      Why: ', item.why));
      lines.push('      init cannot do this: do it by hand (the commands above), then run init again');
      lines.push(`      without a terminal it stays open until: --decide ${item.id}=${enter ?? 'manual'}`);
      lines.push(`      ${helpLine(item.id)}`);
      return lines;
    }
    lines.push(...decisionLines(item, '      ', answers.get(item.id)));
    lines.push(`      ${decideHint(item)}`);
    lines.push(`      ${helpLine(item.id)}`);
  }
  return lines;
}

/** A decision already answered: its title, what it shows (commands, diff), and the answer with what it does. */
function answeredLines(item: Item, option: NonNullable<Item['options']>[number]): string[] {
  return [
    `  ${sanitizeLine(item.title)}`,
    ...item.facts.flatMap(fact => bullet('      - ', fact)),
    ...itemShownLines(item),
    ...bullet('      your answer: ', `${option.label} — ${option.effect}`),
    `      ${decideHint(item)}`,
    `      ${helpLine(item.id)}`,
  ];
}

/** A decision init can do nothing about (decision_class.ts needs_action) — list 4 only on a terminal. */
function needsAction(item: Item, interactive: boolean): boolean {
  return interactive && item.list === 'decision' && classifyDecision(item).kind === 'needs_action';
}

/**
 * The report before acting (spec §1.2): list 1, list 2 with its commands and redacted diffs, list
 * 3 with the options. The `declaration.fields` lines are part of list 1.
 */
export function renderLists(items: readonly Item[], options: RenderOptions): string[] {
  const answers = options.answers ?? new Map<string, string>();
  const interactive = options.interactive;
  const right = items.filter(item => item.list === 'right');
  const change = items.filter(item => item.list === 'change');
  const decision = items.filter(item => item.list === 'decision' && !needsAction(item, interactive));
  const action = items.filter(item => needsAction(item, interactive));
  const lines: string[] = [];
  lines.push(`1. already right (${right.length})`);
  for (const item of right) lines.push(...itemLines(item, answers));
  lines.push(`2. will change (${change.length})`);
  for (const item of change) lines.push(...itemLines(item, answers));
  // C11 S3#4: a decision already answered (`--decide`, or an earlier run's kept answer) is not
  // asked: never under "needs your decision". It is shown apart — what it does, and the answer.
  const chosen = (item: Item) => item.options?.find(option => option.id === answers.get(item.id));
  const open = decision.filter(item => chosen(item) === undefined);
  const answered = decision.filter(item => chosen(item) !== undefined);
  lines.push(`3. needs your decision (${open.length})`);
  for (const item of open) lines.push(...itemLines(item, answers));
  if (answered.length > 0) {
    lines.push(`   answered already (${answered.length}) — not asked:`);
    for (const item of answered) lines.push(...answeredLines(item, chosen(item) as NonNullable<ReturnType<typeof chosen>>));
  }
  if (action.length > 0) {
    lines.push(`4. needs your action (${action.length}) — init cannot do these; they are not asked`);
    for (const item of action) lines.push(...itemLines(item, answers));
  }
  return lines;
}

/** How many titles a summary line names before it says "and N more". */
const NAMED_IN_SUMMARY = 5;

function named(items: readonly Item[]): string {
  const titles = items.slice(0, NAMED_IN_SUMMARY).map(item => sanitizeLine(item.title));
  const more = items.length - titles.length;
  return `${titles.join('; ')}${more > 0 ? `; and ${more} more (listed above)` : ''}`;
}

/**
 * WHAT IS LEFT, IN WORDS (clarity plan P2): the summary under the report names the things — by
 * their titles, never by an id, and never as bare counts ("3 to change, 2 to decide" told the
 * operator nothing about what the run would do). `interactive` as RenderOptions.
 */
export function leftLine(
  items: readonly Item[],
  interactive: boolean,
  answers: ReadonlyMap<string, string> = new Map(),
  notDone: ReadonlySet<string> = new Set(),
): string {
  // `notDone` (run.ts printReport, from the SAME resolution the run acts on — resolve() +
  // heldBackByManual): the items this run will NOT do although listed as changes — dropped after a
  // `skip` answer (their `after` cascade) or held back by a blocking `manual` (review C9 #7: they
  // were named under "init will do").
  // A decision already answered is no longer "you decide" (C9 S3 F6 / S4 F7: the summary printed
  // again before Apply named every answered decision as still open): an answer that makes init act
  // joins what init will do, one left to the operator what only they can do, a skip nothing.
  const answered = (item: Item) => item.options?.find(option => option.id === answers.get(item.id))?.resolves;
  const open = (item: Item) => item.list === 'decision' && answered(item) === undefined;
  const acting = (item: Item) => { const how = answered(item); return how !== undefined && how !== 'manual' && how !== 'skip'; };
  const change = items.filter(item => (item.list === 'change' || (item.list === 'decision' && acting(item))) && !notDone.has(item.id));
  const decide = items.filter(item => open(item) && !needsAction(item, interactive));
  const action = items.filter(item => (open(item) && needsAction(item, interactive)) || (item.list === 'decision' && answered(item) === 'manual'));
  if (change.length === 0 && decide.length === 0 && action.length === 0) return 'everything is already right: nothing is left to do';
  return [
    change.length > 0 ? `init will do: ${named(change)}` : null,
    decide.length > 0 ? `you decide: ${named(decide)}` : null,
    action.length > 0 ? `only you can do: ${named(action)}` : null,
  ]
    .filter((part): part is string => part !== null)
    .join('. ');
}

/**
 * The end of a run that left `needs_action` decisions (run.ts): each with its facts and commands
 * (redacted and sanitized like the report), then the one command that runs init again.
 */
export function renderNeedsAction(items: readonly Item[], rerun: string | null): string[] {
  if (items.length === 0) return [];
  const lines = [`needs your action (${items.length}) — init cannot do these; do them, then run init again:`];
  for (const item of items) {
    lines.push(`  ${sanitizeLine(item.title)}`);
    if (item.why !== undefined) lines.push(...bullet('      Why: ', item.why));
    for (const fact of item.facts) lines.push(...bullet('      - ', fact));
    for (const command of item.commands) lines.push(`      $ ${sanitizeLine(command)}`);
    lines.push(`      ${helpLine(item.id)}`);
  }
  // null: the caller says the re-run itself, once (run.ts prerequisiteStopLines).
  if (rerun !== null) lines.push(`then re-run: ${sanitizeLine(rerun)}`);
  return lines;
}
