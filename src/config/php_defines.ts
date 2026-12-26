/**
 * PHP `define()` EXTRACTOR — reads a v6 config WITHOUT executing it.
 *
 * A v6 install configures itself with ~200 `define()` statements in
 * `<dedalo>/config/` (config.php + config_db.php + config_areas.php +
 * config_core.php). We cannot evaluate that PHP: the TS engine spawns no `php`
 * binary, and v6's own `config.php` is a PROGRAM — it calls `setlocale()`,
 * `session_start_manager()` and includes `class.loader.php`, so `include`-ing it
 * boots the whole application. So we tokenize.
 *
 * Port of the PHP-side `install/class.migration_extractor.php` (the previous,
 * PHP-targeted execution of this same migration), with ONE deliberate fix: that
 * implementation's `is_safe_array()` rejects any bare identifier inside an array
 * literal, so a LIST-OF-CONSTANTS (`[DEDALO_IMAGE_QUALITY_ORIGINAL, '100MB', …]`)
 * silently degraded to `kind:'runtime'` and was dropped — losing every
 * `DEDALO_*_AR_QUALITY` and `DEDALO_CACHE_MANAGER`. Here identifiers are resolved
 * against the symbol table BEFORE any safety check, so those values survive.
 *
 * What resolves to a `literal`: scalars, arrays, maps (incl. nested), string
 * concatenation, references to a previously-defined constant, and `$var` when the
 * variable was assigned a literal earlier in the file.
 * What is `runtime` (value unknowable statically, NEVER baked into the .env):
 * anything touching `$_SERVER`, `dirname()`, `php_sapi_name()`, a function call,
 * a ternary, an unresolved symbol, or a `$var` changed after its assignment
 * (`$var[] = …`, `$var .= …`, `array_push($var, …)`).
 */

/** A value expression that could not be resolved statically. */
const UNRESOLVED = Symbol('unresolved');

export type DefineKind = 'literal' | 'runtime';

export interface DefineRecord {
	readonly name: string;
	/** Resolved JS value when kind==='literal'; null when 'runtime'. */
	readonly value: unknown;
	/** Verbatim source text of the value expression (for the report). */
	readonly raw: string;
	readonly kind: DefineKind;
	readonly file: string;
	readonly line: number;
	/**
	 * The define sits inside a branch (`if (!defined(…))` with or without braces,
	 * `switch (DEDALO_ENTITY)`, `defined(…) || define(…)`, …) rather than at top level,
	 * so which branch wins is a RUNTIME fact a static parse cannot know. Recorded, and surfaced in the report as ambiguous.
	 */
	readonly conditional: boolean;
}

export interface ExtractResult {
	/** name → record. A name defined more than once keeps the FIRST top-level define (PHP semantics: first define wins). */
	readonly records: Map<string, DefineRecord>;
	/** Names defined more than once (any branch) — ambiguous, reported. */
	readonly duplicates: readonly string[];
	/** include/require statements seen and deliberately NOT followed. */
	readonly includes: readonly { file: string; line: number; raw: string }[];
	/** Names appearing in a COMMENTED-OUT define — the operator's deliberate defaults. */
	readonly commentedOut: readonly string[];
}

// ---------------------------------------------------------------------------
// Lexer
// ---------------------------------------------------------------------------

type TokenType = 'id' | 'str' | 'num' | 'var' | 'punct';

interface Token {
	readonly type: TokenType;
	/** For 'str', the DECODED value; otherwise the verbatim text. */
	readonly text: string;
	readonly line: number;
	readonly start: number;
	readonly end: number;
	/**
	 * A double-quoted string whose value this lexer does not know: it interpolates a
	 * variable at runtime, or an escape gives a byte that is no text. Never a literal.
	 */
	readonly opaque?: boolean;
}

/** Frozen grammar table — never mutated, so it carries no cross-request state. */
const PUNCT: ReadonlySet<string> = new Set([
	'(',
	')',
	'[',
	']',
	',',
	'.',
	';',
	'=',
	'>',
	'{',
	'}',
	'?',
	':',
	'-',
	'!',
	'~',
	'<',
	'+',
	'*',
	'/',
	'%',
	'&',
	'|',
	'^',
]);

/** PHP's one-letter escapes of a double-quoted string (`\n`, `\$`, …). Every other `\c` keeps its backslash. */
const DOUBLE_QUOTED_ESCAPES: Readonly<Record<string, string>> = Object.freeze({
	n: '\n',
	t: '\t',
	r: '\r',
	v: '\v',
	e: '\x1b',
	f: '\f',
	'\\': '\\',
	$: '$',
	'"': '"',
});

/** PHP's numeric escapes, read at a backslash: octal, `\x` hexadecimal, `\u{…}` code point. */
const NUMERIC_ESCAPE = /\\(?:([0-7]{1,3})|[xX]([0-9A-Fa-f]{1,2})|u\{([0-9A-Fa-f]{1,8})\})/y;

/** One piece of a string: its value (null = not knowable as text) and the source length it takes. */
interface StringPiece {
	readonly text: string | null;
	readonly length: number;
}

/** The character of a code point, or null when it is none (past the last one, a surrogate half). */
function codePointText(code: number): string | null {
	return code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff) ? null : String.fromCodePoint(code);
}

/** The numeric escape at `at`, or null when there is none. */
function numericEscape(src: string, at: number): StringPiece | null {
	NUMERIC_ESCAPE.lastIndex = at;
	const match = NUMERIC_ESCAPE.exec(src);
	if (match === null) return null;
	const [whole, octal, hex, point] = match;
	const length = whole.length;
	if (point !== undefined) return { text: codePointText(Number.parseInt(point, 16)), length };
	// one BYTE (PHP drops an octal's overflow): below 0x80 it is a character; above, a part of
	// one, and only the running PHP knows what the bytes around it make
	const byte = Number.parseInt((octal ?? hex) as string, octal === undefined ? 16 : 8) & 0xff;
	return { text: byte < 0x80 ? String.fromCharCode(byte) : null, length };
}

/** The escape at `at` (a backslash) of a double-quoted string, as PHP reads it. */
function doubleQuotedEscape(src: string, at: number): StringPiece {
	const next = src[at + 1] ?? '';
	const simple = Object.hasOwn(DOUBLE_QUOTED_ESCAPES, next) ? DOUBLE_QUOTED_ESCAPES[next] : null;
	if (typeof simple === 'string') return { text: simple, length: 2 };
	// `\u{` that is no code point does not compile in PHP: nothing to know
	return (
		numericEscape(src, at) ?? { text: src.startsWith('u{', at + 1) ? null : `\\${next}`, length: 2 }
	);
}

/** The piece of a single-quoted string at `at`: only `\'` and `\\` are escapes. */
function singleQuotedPiece(src: string, at: number): StringPiece {
	const next = src[at + 1] ?? '';
	if (src[at] !== '\\') return { text: src[at] as string, length: 1 };
	return { text: next === "'" || next === '\\' ? next : `\\${next}`, length: 2 };
}

/** The piece of a double-quoted string at `at`: an escape, a `$` that interpolates, or the character. */
function doubleQuotedPiece(src: string, at: number): StringPiece {
	if (src[at] === '\\') return doubleQuotedEscape(src, at);
	const interpolates = src[at] === '$' && /[A-Za-z_{\u0080-\uffff]/.test(src[at + 1] ?? '');
	return { text: interpolates ? null : (src[at] as string), length: 1 };
}

/** The string literal opening at `start`: its decoded value — its source, `opaque`, when a piece has none. */
function readString(src: string, start: number): { text: string; end: number; opaque: boolean } {
	const quote = src[start] as string;
	const pieceAt = quote === "'" ? singleQuotedPiece : doubleQuotedPiece;
	let text = '';
	let opaque = false;
	let i = start + 1;
	while (i < src.length && src[i] !== quote) {
		const piece = pieceAt(src, i);
		opaque ||= piece.text === null;
		text += piece.text ?? '';
		i += piece.length;
	}
	return { text: opaque ? src.slice(start + 1, i) : text, end: i + 1, opaque };
}

/** Tokenize PHP, dropping comments and whitespace. Comment text is captured separately. */
function lex(src: string): { tokens: Token[]; comments: string[] } {
	const tokens: Token[] = [];
	const comments: string[] = [];
	let i = 0;
	let line = 1;
	const n = src.length;

	while (i < n) {
		const c = src[i] as string;

		if (c === '\n') {
			line++;
			i++;
			continue;
		}
		if (c === ' ' || c === '\t' || c === '\r') {
			i++;
			continue;
		}

		// comments: // … , # … , /* … */
		if ((c === '/' && src[i + 1] === '/') || c === '#') {
			const start = i;
			while (i < n && src[i] !== '\n') i++;
			comments.push(src.slice(start, i));
			continue;
		}
		if (c === '/' && src[i + 1] === '*') {
			const start = i;
			i += 2;
			while (i < n && !(src[i] === '*' && src[i + 1] === '/')) {
				if (src[i] === '\n') line++;
				i++;
			}
			i += 2;
			comments.push(src.slice(start, i));
			continue;
		}

		// <?php / ?>
		if (c === '<' && src.startsWith('<?php', i)) {
			i += 5;
			continue;
		}
		if (c === '?' && src[i + 1] === '>') {
			// PHP ends the statement here
			tokens.push({ type: 'punct', text: ';', line, start: i, end: i });
			i += 2;
			continue;
		}

		// strings
		if (c === "'" || c === '"') {
			const literal = readString(src, i);
			tokens.push({
				type: 'str',
				text: literal.text,
				line,
				start: i,
				end: literal.end,
				opaque: literal.opaque,
			});
			line += src.slice(i, literal.end).split('\n').length - 1;
			i = literal.end;
			continue;
		}

		// variables ($foo, $_SERVER)
		if (c === '$') {
			const start = i;
			i++;
			while (i < n && /[A-Za-z0-9_]/.test(src[i] as string)) i++;
			tokens.push({ type: 'var', text: src.slice(start, i), line, start, end: i });
			continue;
		}

		// numbers
		if (/[0-9]/.test(c)) {
			const start = i;
			while (i < n && /[0-9._]/.test(src[i] as string)) i++;
			tokens.push({ type: 'num', text: src.slice(start, i), line, start, end: i });
			continue;
		}

		// identifiers / keywords / constants
		if (/[A-Za-z_\\]/.test(c)) {
			const start = i;
			while (i < n && /[A-Za-z0-9_\\]/.test(src[i] as string)) i++;
			tokens.push({ type: 'id', text: src.slice(start, i), line, start, end: i });
			continue;
		}

		// '=>' as one token
		if (c === '=' && src[i + 1] === '>') {
			tokens.push({ type: 'punct', text: '=>', line, start: i, end: i + 2 });
			i += 2;
			continue;
		}

		if (PUNCT.has(c)) {
			tokens.push({ type: 'punct', text: c, line, start: i, end: i + 1 });
			i++;
			continue;
		}

		i++; // anything else (`@`, a stray byte) — skipped
	}

	return { tokens, comments };
}

// ---------------------------------------------------------------------------
// Expression evaluation (over a token slice)
// ---------------------------------------------------------------------------

interface EvalContext {
	readonly consts: Map<string, unknown>;
	readonly vars: Map<string, unknown>;
}

/** A PHP number literal: a leading 0 is octal; `08` does not compile. */
function numberLiteral(text: string): number | typeof UNRESOLVED {
	const digits = text.replace(/_/g, '');
	const parsed = /^0\d/.test(digits) ? Number(`0o${digits.slice(1)}`) : Number(digits);
	return Number.isFinite(parsed) ? parsed : UNRESOLVED;
}

/** A PHP array as a list or a map; one with both kinds of element (`['a', 'k' => 'b']`) fits neither. */
function arrayValue(list: unknown[], map: Record<string, unknown>): unknown {
	if (Object.keys(map).length === 0) return list;
	return list.length === 0 ? map : UNRESOLVED;
}

/**
 * Evaluate the token slice [from, to) as a PHP value expression.
 * Returns UNRESOLVED for anything not statically knowable.
 */
function evalExpr(tokens: Token[], from: number, to: number, ctx: EvalContext): unknown {
	let pos = from;

	const peek = (): Token | undefined => (pos < to ? tokens[pos] : undefined);

	function parsePrimary(): unknown {
		const t = peek();
		if (t === undefined) return UNRESOLVED;

		// unary minus
		if (t.type === 'punct' && t.text === '-') {
			pos++;
			const inner = parsePrimary();
			return typeof inner === 'number' ? -inner : UNRESOLVED;
		}

		if (t.type === 'str') {
			pos++;
			return t.opaque === true ? UNRESOLVED : t.text;
		}

		if (t.type === 'num') {
			pos++;
			return numberLiteral(t.text);
		}

		// $var — resolvable only if a literal was assigned earlier
		if (t.type === 'var') {
			pos++;
			// $_SERVER and friends are runtime by definition
			if (!ctx.vars.has(t.text)) return UNRESOLVED;
			return ctx.vars.get(t.text);
		}

		if (t.type === 'punct' && t.text === '[') {
			pos++;
			return parseArrayBody(']');
		}

		if (t.type === 'id') {
			const lower = t.text.toLowerCase();
			if (lower === 'true') {
				pos++;
				return true;
			}
			if (lower === 'false') {
				pos++;
				return false;
			}
			if (lower === 'null') {
				pos++;
				return null;
			}
			if (lower === 'array' && tokens[pos + 1]?.text === '(') {
				pos += 2;
				return parseArrayBody(')');
			}
			// A function call — runtime (dirname(), php_sapi_name(), fix_cascade_config_var()…)
			if (tokens[pos + 1]?.text === '(') return UNRESOLVED;
			// A bare identifier = a constant reference. THIS is the case the PHP
			// original mishandled inside arrays.
			pos++;
			if (!ctx.consts.has(t.text)) return UNRESOLVED;
			return ctx.consts.get(t.text);
		}

		return UNRESOLVED;
	}

	/** Elements until the closing bracket. Handles `k => v` maps and plain lists. */
	function parseArrayBody(close: string): unknown {
		const list: unknown[] = [];
		const map: Record<string, unknown> = {};

		while (pos < to) {
			const t = peek();
			if (t === undefined) return UNRESOLVED;
			if (t.type === 'punct' && t.text === close) {
				pos++;
				return arrayValue(list, map);
			}
			if (t.type === 'punct' && t.text === ',') {
				pos++;
				continue;
			}

			const first = parseConcat();
			if (first === UNRESOLVED) return UNRESOLVED;

			const next = peek();
			if (next !== undefined && next.type === 'punct' && next.text === '=>') {
				pos++;
				const value = parseConcat();
				if (value === UNRESOLVED) return UNRESOLVED;
				map[String(first)] = value;
			} else {
				list.push(first);
			}
			// Anything but the end of the element (`$x['k']`, `60 * 60`) makes it no literal.
			if (peek()?.text !== ',' && peek()?.text !== close) return UNRESOLVED;
		}
		return UNRESOLVED;
	}

	/** `a . b . c` string concatenation. */
	function parseConcat(): unknown {
		let left = parsePrimary();
		if (left === UNRESOLVED) return UNRESOLVED;

		while (pos < to) {
			const t = peek();
			if (t === undefined || t.type !== 'punct' || t.text !== '.') break;
			pos++;
			const right = parsePrimary();
			if (right === UNRESOLVED) return UNRESOLVED;
			if (
				(typeof left !== 'string' && typeof left !== 'number') ||
				(typeof right !== 'string' && typeof right !== 'number')
			) {
				return UNRESOLVED;
			}
			left = `${left}${right}`;
		}
		return left;
	}

	const result = parseConcat();
	// Trailing tokens we didn't model (a ternary `? :`, an operator) ⇒ not a literal.
	if (pos < to) {
		const rest = tokens.slice(pos, to).filter((t) => t.text !== ';');
		if (rest.length > 0) return UNRESOLVED;
	}
	return result;
}

// ---------------------------------------------------------------------------
// Extraction
// ---------------------------------------------------------------------------

/** Find the index of the `close` matching the `open` at openIdx (a string holding one is text). */
function matchPair(tokens: Token[], openIdx: number, open: string, close: string): number {
	let depth = 0;
	for (let i = openIdx; i < tokens.length; i++) {
		const token = tokens[i] as Token;
		if (token.type !== 'punct') continue;
		if (token.text === open) depth++;
		else if (token.text === close) {
			depth--;
			if (depth === 0) return i;
		}
	}
	return -1;
}

const matchParen = (tokens: Token[], openIdx: number): number =>
	matchPair(tokens, openIdx, '(', ')');

/** The statements whose body may be a block written `(…): … end<keyword>;`. */
const BLOCK_KEYWORDS: ReadonlySet<string> = new Set(['if', 'for', 'foreach', 'while', 'switch']);

/** Does the block keyword at `index` open the `:` form (`if (…):`)? */
function opensColonBlock(tokens: Token[], index: number): boolean {
	const token = tokens[index] as Token;
	if (token.type !== 'id' || !BLOCK_KEYWORDS.has(token.text.toLowerCase())) return false;
	if (tokens[index + 1]?.text !== '(') return false;
	const close = matchParen(tokens, index + 1);
	return close !== -1 && tokens[close + 1]?.text === ':';
}

/** How a token moves the block depth: into a block, out of one, or not at all. */
function blockStep(tokens: Token[], index: number): number {
	const token = tokens[index] as Token;
	if (token.type === 'punct') return token.text === '{' ? 1 : token.text === '}' ? -1 : 0;
	if (token.type !== 'id') return 0;
	if (opensColonBlock(tokens, index)) return 1;
	const lower = token.text.toLowerCase();
	return lower.startsWith('end') && BLOCK_KEYWORDS.has(lower.slice(3)) ? -1 : 0;
}

/**
 * Per token: may it NOT run when the file does? True inside a block, and for a token that
 * does not BEGIN its statement — `if (…) define(…)`, `else define(…)`,
 * `defined('X') || define('X', …)`: what stands before it decides.
 */
function conditionalTokens(tokens: Token[]): boolean[] {
	let depth = 0;
	let previous = ';';
	return tokens.map((token, index) => {
		depth = Math.max(0, depth + blockStep(tokens, index));
		const begins = previous === ';' || previous === '}';
		previous = token.type === 'str' ? '' : token.text;
		return depth > 0 || !begins;
	});
}

/** PHP's constructs and functions that write into a variable handed to them. */
const WRITING_CALLS: ReadonlySet<string> = new Set([
	...['unset', 'list', 'settype', 'parse_str', 'exec', 'preg_match', 'preg_match_all'],
	...['array_push', 'array_pop', 'array_shift', 'array_unshift', 'array_splice'],
	...['array_walk', 'array_walk_recursive', 'array_multisort', 'shuffle'],
	...['sort', 'rsort', 'usort', 'asort', 'arsort', 'uasort', 'ksort', 'krsort', 'uksort'],
	...['natsort', 'natcasesort'],
]);

/** Does the `[` at `index` open what is assigned to: `[$a, $b] = …`, `foreach (… as [$a, $b])`? */
function opensPattern(tokens: Token[], index: number): boolean {
	if (isBound(tokens, index)) return true;
	const before = tokens[index - 1];
	if (before?.type === 'var' || before?.type === 'id' || before?.text === ']') return false;
	const close = matchPair(tokens, index, '[', ']');
	return close !== -1 && assigns(operatorAt(tokens, close + 1));
}

/**
 * Per token: does it stand directly in the parentheses of a call that writes into its
 * arguments, or in the brackets of a list that is assigned to?
 */
function writtenArguments(tokens: Token[]): boolean[] {
	const written: boolean[] = [];
	return tokens.map((token, index) => {
		if (token.type !== 'punct') return written.at(-1) === true;
		if (token.text === '(') {
			written.push(WRITING_CALLS.has(tokens[index - 1]?.text.toLowerCase() ?? ''));
		} else if (token.text === '[') {
			written.push(written.at(-1) === true || opensPattern(tokens, index));
		} else if (token.text === ')' || token.text === ']') written.pop();
		return false;
	});
}

/** The index after a variable and its `[…]` element accesses. */
function afterElements(tokens: Token[], index: number): number {
	let next = index + 1;
	while (tokens[next]?.text === '[' && tokens[next]?.type === 'punct') {
		const close = matchPair(tokens, next, '[', ']');
		if (close === -1) return next;
		next = close + 1;
	}
	return next;
}

const OPERATOR_CHARS = '=.+-*/%&|^?<>';
/** The operators that change what a variable holds without replacing it. */
const CHANGING_OPERATORS: readonly string[] = [
	...['.=', '+=', '-=', '*=', '**=', '/=', '%=', '&=', '|=', '^=', '<<=', '>>=', '??='],
	...['++', '--'],
];

/** The operator characters from `index` on, joined (the lexer gives one token each). */
function operatorAt(tokens: Token[], index: number): string {
	let end = index;
	while (tokens[end]?.type === 'punct' && OPERATOR_CHARS.includes(tokens[end]?.text[0] ?? ' ')) {
		end++;
	}
	const run = tokens.slice(index, end);
	return run.map((token) => token.text).join('');
}

/** Is it `=`, whatever sign the value starts with (`=-1`, `=&$y`), and not `==` or `=>`? */
const assigns = (operator: string): boolean =>
	operator.startsWith('=') && !operator.startsWith('==') && !operator.startsWith('=>');

/** Is the variable at `index` bound by reference, or by a `foreach (… as …)`? */
function isBound(tokens: Token[], index: number): boolean {
	const [third, second, first] = tokens.slice(Math.max(0, index - 3), index).map((t) => t.text);
	if (first === '&') return second !== '&';
	return first?.toLowerCase() === 'as' || (first === '=>' && third?.toLowerCase() === 'as');
}

/** Does `++` or `--` stand before the variable at `index`? */
function isStepped(tokens: Token[], index: number): boolean {
	const [first, second] = tokens.slice(Math.max(0, index - 2), index).map((t) => t.text);
	return first === second && (first === '+' || first === '-');
}

type VariableEffect = 'assign' | 'change' | 'none';

/**
 * What the source does to the variable at `index`: a plain `$var = …` gives it a value;
 * `$var[] = …`, `$var['k'] = …`, `$var .= …`, `array_push($var, …)` change the one it has to
 * something this reader does not follow (RDF-27); anything else only reads it.
 */
function variableEffect(
	tokens: Token[],
	index: number,
	written: readonly boolean[],
): VariableEffect {
	if (tokens[index]?.type !== 'var') return 'none';
	if (written[index] === true) return 'change';
	if (isBound(tokens, index) || isStepped(tokens, index)) return 'change';
	const next = afterElements(tokens, index);
	const operator = operatorAt(tokens, next);
	if (assigns(operator)) return next === index + 1 ? 'assign' : 'change';
	return CHANGING_OPERATORS.some((sign) => operator.startsWith(sign)) ? 'change' : 'none';
}

/** The effect of every token of a file ('none' for all but variables). */
function variableEffects(tokens: Token[]): VariableEffect[] {
	const written = writtenArguments(tokens);
	return tokens.map((_, index) => variableEffect(tokens, index, written));
}

/** Forget the variable at `index`; `$GLOBALS['x']` is `$x`. */
function forgetVariable(ctx: EvalContext, tokens: Token[], index: number): void {
	const name = tokens[index]?.text ?? '';
	const key = tokens[index + 2];
	if (name !== '$GLOBALS') ctx.vars.delete(name);
	else if (key?.type === 'str') ctx.vars.delete(`$${key.text}`);
	else ctx.vars.clear();
}

/** Forget what the expression [from, to) writes to: `$a = $b = 1`, `$n = array_push($x, 1)`. */
function forgetWritten(
	ctx: EvalContext,
	tokens: Token[],
	effects: readonly VariableEffect[],
	[from, to]: readonly [number, number],
): void {
	for (let at = from; at < to; at++) {
		if (effects[at] !== 'none') forgetVariable(ctx, tokens, at);
	}
}

/** The index where the expression from `from` ends: its `;`, or the `)` of what holds it. */
function expressionEnd(tokens: Token[], from: number): number {
	let depth = 0;
	for (let i = from; i < tokens.length; i++) {
		const token = tokens[i] as Token;
		if (token.type !== 'punct') continue;
		if (token.text === ';') return i;
		if (token.text === '(') depth++;
		else if (token.text === ')' && --depth < 0) return i;
	}
	return tokens.length;
}

const COMMENTED_DEFINE = /define\s*\(\s*['"]([A-Z_0-9]+)['"]/g;
/** Frozen keyword table — never mutated, so it carries no cross-request state. */
const INCLUDE_KEYWORDS: ReadonlySet<string> = new Set([
	'include',
	'include_once',
	'require',
	'require_once',
]);

/**
 * Extract every `define()` from the given files, in order. Later files see the
 * constants defined by earlier ones (the symbol table is shared), mirroring the
 * include order of a real boot.
 */
export function extractDefines(files: readonly { path: string; content: string }[]): ExtractResult {
	const records = new Map<string, DefineRecord>();
	const duplicates: string[] = [];
	const includes: { file: string; line: number; raw: string }[] = [];
	const commentedOut = new Set<string>();
	const consts = new Map<string, unknown>();
	const vars = new Map<string, unknown>();
	/**
	 * The verbatim SOURCE of each `$var` assignment. A real v6 install writes
	 * `$path = dirname(…) . '/private/config.inc'; include $path;` — the include
	 * statement alone says nothing, so without the assignment text we would report
	 * "an include we didn't follow" and be unable to say it was the config. The
	 * target is unresolvable statically (dirname() is runtime), but its SOURCE tells
	 * the operator exactly which file we skipped.
	 */
	const varSource = new Map<string, string>();
	const ctx: EvalContext = { consts, vars };

	for (const file of files) {
		const { tokens, comments } = lex(file.content);

		for (const comment of comments) {
			COMMENTED_DEFINE.lastIndex = 0;
			let m = COMMENTED_DEFINE.exec(comment);
			while (m !== null) {
				commentedOut.add(m[1] as string);
				m = COMMENTED_DEFINE.exec(comment);
			}
		}

		const conditional = conditionalTokens(tokens);
		const effects = variableEffects(tokens);

		for (let i = 0; i < tokens.length; i++) {
			const token = tokens[i] as Token;

			if (token.type === 'id' && INCLUDE_KEYWORDS.has(token.text.toLowerCase())) {
				// Seen, deliberately NOT followed: the migration reads <v6>/config/ only.
				let end = i;
				while (end < tokens.length && tokens[end]?.text !== ';') end++;
				let raw = file.content
					.slice(token.start, tokens[Math.min(end, tokens.length - 1)]?.end ?? token.end)
					.trim();
				// `include $path;` — resolve the variable back to the expression that
				// built it, or the report cannot say WHICH file was skipped.
				const arg = tokens[i + 1];
				if (arg?.type === 'var' && varSource.has(arg.text)) {
					raw = `${raw}   (${arg.text} = ${varSource.get(arg.text)})`;
				}
				includes.push({ file: file.path, line: token.line, raw });
				continue;
			}

			// What the variable holds is no longer the literal assigned.
			if (effects[i] === 'change') {
				forgetVariable(ctx, tokens, i);
				continue;
			}

			// `$var = <literal>;` — so `define('X', $var)` can resolve (form (j)). Assigned in a
			// branch, its value is as unknown as a branch's define.
			if (effects[i] === 'assign') {
				const end = expressionEnd(tokens, i + 2);
				const value = conditional[i] === true ? UNRESOLVED : evalExpr(tokens, i + 2, end, ctx);
				forgetWritten(ctx, tokens, effects, [i + 2, end]);
				if (value !== UNRESOLVED) vars.set(token.text, value);
				else vars.delete(token.text);
				// Keep the SOURCE even when the value is runtime-unresolvable.
				const from = tokens[i + 2]?.start;
				const to = tokens[Math.max(i + 2, end - 1)]?.end;
				if (from !== undefined && to !== undefined) {
					varSource.set(token.text, file.content.slice(from, to).trim());
				}
				i = end;
				continue;
			}

			if (token.type !== 'id' || token.text.toLowerCase() !== 'define') continue;
			const open = i + 1;
			if (tokens[open]?.text !== '(') continue;
			const close = matchParen(tokens, open);
			if (close === -1) continue;

			const nameToken = tokens[open + 1];
			if (nameToken === undefined || nameToken.type !== 'str') {
				i = close;
				continue;
			}
			if (tokens[open + 2]?.text !== ',') {
				i = close;
				continue;
			}

			const name = nameToken.text;
			const valueFrom = open + 3;
			const value = evalExpr(tokens, valueFrom, close, ctx);
			forgetWritten(ctx, tokens, effects, [valueFrom, close]);
			const rawStart = tokens[valueFrom]?.start ?? nameToken.end;
			const rawEnd = tokens[close - 1]?.end ?? rawStart;

			const record: DefineRecord = {
				name,
				value: value === UNRESOLVED ? null : value,
				raw: file.content.slice(rawStart, rawEnd).trim(),
				kind: value === UNRESOLVED ? 'runtime' : 'literal',
				file: file.path,
				line: token.line,
				conditional: conditional[i] === true,
			};

			if (records.has(name)) {
				// PHP: the FIRST define wins; a second one is a no-op (and a warning).
				// Keep the first, but surface the name — a static parse cannot know
				// which branch of an if/switch actually ran.
				if (!duplicates.includes(name)) duplicates.push(name);
			} else {
				records.set(name, record);
				// Only a top-level literal may seed the symbol table for later folds.
				if (record.kind === 'literal' && !record.conditional) consts.set(name, record.value);
			}

			i = close;
		}
	}

	return {
		records,
		duplicates,
		includes,
		// A name that is ALSO actively defined was merely commented as an example —
		// only the ones left purely commented are the operator's deliberate defaults.
		commentedOut: [...commentedOut].filter((name) => !records.has(name)).sort(),
	};
}
