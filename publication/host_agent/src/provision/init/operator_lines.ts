/**
 * THE LINES OF AN OPERATOR'S OWN FILE, AS INIT SHOWS THEM (RDA-1551).
 *
 * init shows the hand-written lines it removes from a vhost. Whatever the operator added inside
 * those blocks is among them, and a list of the directives that carry a secret is never whole: each
 * round found one more. So these lines are read the other way round. An argument is shown only
 * when it is known to be harmless: the arguments of a directive on the closed list below, the NAME
 * a naming directive sets, a variable reference, a number, `on`/`off`. Every other argument, of
 * every other directive, is `***`. The line number and the directive stay, so the operator still
 * finds the line in the file. report.ts redactLine then reads what is left, as it reads every line.
 *
 * A line that continues the one before it is a value of that directive: nothing of it is shown.
 *
 * PURE, ZERO-DEPENDENCY (tests/provision_zero_dep.test.ts): ./report only.
 */
import { REDACTED, variablesOnly } from './report';

/** Arguments that are paths, addresses, patterns or keywords (both servers; lower case, as both compare them). */
const SHOWN = new Set(
	(
		'location root alias include index try_files internal deny allow satisfy limit_except default_type types charset autoindex expires etag ' +
		'access_log error_log log_not_found proxy_pass proxy_http_version proxy_redirect proxy_buffering proxy_request_buffering ' +
		'proxy_connect_timeout proxy_read_timeout proxy_send_timeout client_max_body_size fastcgi_pass fastcgi_index fastcgi_split_path_info ' +
		'fastcgi_read_timeout fastcgi_buffers fastcgi_buffer_size fastcgi_buffering auth_basic_user_file server listen server_name ' +
		'directory directorymatch locationmatch files filesmatch ifmodule ifdefine virtualhost documentroot servername serveralias scriptalias aliasmatch ' +
		'options allowoverride order directoryindex directoryslash sethandler forcetype addtype addhandler acceptpathinfo cgipassauth ' +
		'rewriteengine rewritebase rewriterule proxypass proxypassmatch proxypassreverse proxypreservehost proxytimeout sslproxyengine ' +
		'errorlog customlog loglevel authtype authname authuserfile sslengine includeoptional redirect redirectmatch limitrequestbody'
	).split(' '),
);

/** Directives whose first argument (after `set`, `always`…) is the NAME of what they set. */
const NAMING =
	/^(?:set|setenv|setenvif|setenvifnocase|define|add_header|header|requestheader|[a-z][a-z0-9]*_(?:param|set_header)|php_(?:admin_)?(?:value|flag))$/;
/** The words `Header` and `RequestHeader` take before the name. */
const HEADER_VERB = /^(?:set|append|add|merge|setifempty|always|onsuccess|unset|edit\*?)$/i;
const NAME = /^["']?\$?[A-Za-z_][A-Za-z0-9_.-]*["']?$/;
const HARMLESS = /^(?:on|off|all|granted|denied|-?\d{1,6}[kmgsdhy]?)$/i;
/** A directive's own name. A longer or stranger first word is not one: it may be a value on a line of its own. */
const DIRECTIVE = /^<?\/?[A-Za-z][A-Za-z0-9_]{0,39}>?$/;

/** Blanks, a quoted argument (its closing quote may be missing), `${name}`, a statement's sign, or the rest of a word. */
const NGINX_TOKEN =
	/\s+|"(?:\\.|[^"\\])*"?|'(?:\\.|[^'\\])*'?|\$\{[A-Za-z0-9_]*\}|[{};]|(?:\\.|[^\s{};"'\\$])+|[$\\]/g;
const APACHE_TOKEN =
	/\s+|"(?:\\.|[^"\\])*"?|'(?:\\.|[^'\\])*'?|%\{[^}\s]*\}|(?:\\.|[^\s"'\\%])+|[%\\]/g;

type Server = 'apache' | 'nginx';

/** Only variable references of `server`. In Apache a bare `$name` is none: it is the text itself (`SetEnv X $ecret1234`). */
function onlyVariables(value: string, server: Server): boolean {
	return variablesOnly(value) && (server === 'nginx' || !/\$(?!\{)/.test(value));
}

/** What was read of the statement so far. */
interface Statement {
	readonly server: Server;
	/** Lower case, without `<` and `</`; null before its first word. */
	directive: string | null;
	/** The name a naming directive sets was shown already. */
	named: boolean;
}

/** An argument of `directive`, shown or not. */
function argument(statement: Statement, word: string): string {
	const directive = statement.directive ?? '';
	if (SHOWN.has(directive)) return directive === 'rewriterule' ? withoutFlagValues(word) : word;
	if (!statement.named && NAMING.test(directive)) return nameSet(statement, word);
	const bare = word.replace(/>$/, '');
	return onlyVariables(bare, statement.server) || HARMLESS.test(bare) ? word : REDACTED;
}

/** The first argument of a naming directive, or the verb before it. */
function nameSet(statement: Statement, word: string): string {
	if (/header$/.test(statement.directive ?? '') && HEADER_VERB.test(word)) return word;
	statement.named = true;
	return NAME.test(word) ? word : REDACTED;
}

/** RewriteRule's flags set variables and cookies: `[E=NAME:v]`, `[CO=NAME:v]` keep the name. */
function withoutFlagValues(word: string): string {
	return word.replace(
		/\b((?:E|env|CO|cookie)=[^:\],]+:)([^\],]+)/gi,
		(whole, name: string, value: string) =>
			onlyVariables(value, 'apache') ? whole : `${name}${REDACTED}`,
	);
}

/** A statement's first word: a directive's name, or a value on a line of its own. */
function firstWord(statement: Statement, word: string): string {
	statement.directive = word.replace(/^<\/?|>$/g, '').toLowerCase();
	statement.named = false;
	return DIRECTIVE.test(word) ? word : REDACTED;
}

/** One word that no blank separates into parts: `"a"b` is several tokens and one argument. */
function shownWord(statement: Statement, word: string): string {
	if (/^[{};]+$/.test(word)) return word;
	return statement.directive === null ? firstWord(statement, word) : argument(statement, word);
}

function shownLine(line: string, server: Server): string {
	const statement: Statement = { server, directive: null, named: false };
	const out: string[] = [];
	let word = '';
	const flush = () => {
		if (word !== '') out.push(shownWord(statement, word));
		word = '';
	};
	for (const [token] of line.matchAll(server === 'nginx' ? NGINX_TOKEN : APACHE_TOKEN)) {
		const sign = server === 'nginx' && /^[{};]$/.test(token);
		if (!sign && token.trim() !== '') {
			word += token;
			continue;
		}
		flush();
		out.push(token);
		if (sign) statement.directive = null;
	}
	flush();
	// Several arguments in a row not shown read as one.
	return out.join('').replace(/\*\*\*(?:\s\*\*\*)+/g, REDACTED);
}

/** Does the directive of this line go on in the next one? */
function goesOn(line: string, server: Server): boolean {
	const text = line.trimEnd();
	if (server === 'apache') return text.endsWith('\\');
	return text !== '' && !/^\s*#/.test(text) && !/[{};]$/.test(text.replace(/\s#.*$/, ''));
}

/** A comment may be a directive that was switched off: read as one. */
function shownComment(line: string, server: Server): string {
	const mark = /^\s*#+\s*/.exec(line)?.[0] ?? '';
	return `${mark}${shownLine(line.slice(mark.length), server)}`;
}

export interface OperatorLine {
	readonly line: number;
	readonly text: string;
}

/** Hand-written lines of one operator file (`rows` in file order), each with only its harmless words. */
export function shownOperatorLines(rows: readonly OperatorLine[], server: Server): OperatorLine[] {
	let open: number | null = null; // the number of the line that would go on from the one before
	return rows.map(({ line, text }) => {
		const continued = open === line;
		open = goesOn(text, server) ? line + 1 : null;
		if (continued && text.trim() !== '')
			return { line, text: `${/^\s*/.exec(text)?.[0] ?? ''}${REDACTED}` };
		return {
			line,
			text: /^\s*#/.test(text) ? shownComment(text, server) : shownLine(text, server),
		};
	});
}
