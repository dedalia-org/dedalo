/**
 * The API action index of `docs/api/dedalo_api_v1.md`, RENDERED from the action registry
 * (P3-26). The page's hand-kept "Registered actions" lists had drifted from
 * `src/core/api/dispatch.ts` (registered actions missing, a whole class described as not
 * existing); a list that is rendered cannot drift, and `api_action_docs_tripwire` demands
 * the page hold exactly what this renders.
 *
 * PURE: it renders what it is given. The caller passes the registry's pairs and the
 * dispatcher's own gate decisions — the no-login set and the `runsWithoutCsrfToken`
 * predicate itself, never a copy of its rule — so the cells follow the dispatcher when it
 * changes, the gate's controls can plant inputs, and the generator
 * (`scripts/gen_api_action_docs.ts`) passes the live ones.
 */

/** The page whose generated region this owns. */
export const API_ACTION_DOCS_PAGE = 'docs/api/dedalo_api_v1.md';

export const API_ACTIONS_BEGIN =
	'<!-- BEGIN GENERATED — the action registry (src/core/api/dispatch.ts) · regenerate: bun run docs:api-actions -->';
export const API_ACTIONS_END = '<!-- END GENERATED -->';

/** One registered `(dd_api, action)` pair, as `listRegisteredActions()` yields it. */
export interface ActionPair {
	apiClass: string;
	action: string;
}

/** The dispatcher's per-pair gate decisions, keyed `${dd_api}:${action}`. */
export interface ActionGateSets {
	/** `NO_LOGIN_ACTIONS` — gate 2 refuses a caller without a session any action outside it. */
	noLogin: ReadonlySet<string>;
	/** `runsWithoutCsrfToken` — does the pair run with no token check, for this kind of caller? */
	tokenFree: (key: string, anonymous: boolean) => boolean;
}

/** Whether a session is required — gate 2 of `dispatchRqo`. */
function sessionCell(key: string, sets: ActionGateSets): string {
	return sets.noLogin.has(key) ? 'optional' : 'required';
}

/**
 * When the CSRF token is checked, read off the dispatcher's predicate for both kinds of
 * caller. A caller without a session only reaches a no-login action, so for any other the
 * logged-in verdict is the whole answer.
 */
function csrfCell(key: string, sets: ActionGateSets): string {
	const withSession = !sets.tokenFree(key, false);
	if (!sets.noLogin.has(key)) return withSession ? 'checked' : 'never checked (exempt)';
	const anonymous = !sets.tokenFree(key, true);
	if (withSession && anonymous) return 'checked';
	if (withSession) return 'checked with a session; none without one';
	if (anonymous) return 'checked without a session; none with one';
	return 'never checked (exempt)';
}

/**
 * The generated region, markers included: a legend and one table row per pair. Classes keep
 * the registry's order; actions are sorted within a class, so a reordered handler table is
 * not a docs change.
 */
export function renderApiActionTable(pairs: readonly ActionPair[], sets: ActionGateSets): string {
	const classes: string[] = [];
	const byClass = new Map<string, string[]>();
	for (const { apiClass, action } of pairs) {
		if (!byClass.has(apiClass)) {
			classes.push(apiClass);
			byClass.set(apiClass, []);
		}
		byClass.get(apiClass)?.push(action);
	}
	const rows = classes.flatMap((apiClass) =>
		[...(byClass.get(apiClass) ?? [])].sort().map((action) => {
			const key = `${apiClass}:${action}`;
			return `| \`${apiClass}\` | \`${action}\` | ${sessionCell(key, sets)} | ${csrfCell(key, sets)} |`;
		}),
	);
	return [
		API_ACTIONS_BEGIN,
		'',
		`${pairs.length} actions in ${classes.length} classes. **Session**: \`required\` refuses a caller without one (\`auth.not_logged\`); \`optional\` is the no-login set. **CSRF token**: when the dispatcher compares the token the client sends against the session's. An action that runs with no token check must still arrive as \`application/json\` — a cross-site page cannot send that without a preflight the server never grants.`,
		'',
		'| `dd_api` | `action` | Session | CSRF token |',
		'|---|---|---|---|',
		...rows,
		'',
		API_ACTIONS_END,
	].join('\n');
}

/** The page with its generated region replaced by `generated`. Throws when the markers are missing. */
export function spliceApiActions(existing: string, generated: string): string {
	const begin = existing.indexOf(API_ACTIONS_BEGIN);
	const end = existing.indexOf(API_ACTIONS_END, begin === -1 ? 0 : begin);
	if (begin === -1 || end === -1) {
		throw new Error(
			`${API_ACTION_DOCS_PAGE} has no BEGIN/END GENERATED markers around the action index — add them once; everything between them is rendered from the action registry.`,
		);
	}
	return existing.slice(0, begin) + generated + existing.slice(end + API_ACTIONS_END.length);
}

/** The generated region of a page (markers included), or null when it has none. */
export function generatedRegion(page: string): string | null {
	const begin = page.indexOf(API_ACTIONS_BEGIN);
	const end = page.indexOf(API_ACTIONS_END, begin === -1 ? 0 : begin);
	return begin === -1 || end === -1 ? null : page.slice(begin, end + API_ACTIONS_END.length);
}

/** The page with its generated region cut out — the hand-written prose around it. */
export function proseOutsideRegion(page: string): string {
	const region = generatedRegion(page);
	return region === null ? page : page.replace(region, '');
}

/**
 * Lines of hand-written prose that claim to be the registry: every line outside the generated
 * region that a "registered action(s)" phrase touches. The phrase is matched on the WORDS
 * ALONE — each line's HTML tags and entities, then every character that is not a letter
 * (markup, code-span ticks, quote and list prefixes, emphasis, line breaks), read as a space —
 * so no markdown or HTML between the two words hides them. The drifted lists all spoke that
 * way; with the index generated, no prose needs the phrase, so its absence is the rule.
 * HONEST LIMIT: a list under other words is not seen (nor a tag split across two lines); the
 * guarantee is the generated table, this leg only stops the old form returning.
 */
export function registryClaimLines(prose: string): string[] {
	const lines = prose.split('\n');
	let words = '';
	const lineOf: number[] = [];
	lines.forEach((line, index) => {
		const plain = line.replace(/<[^>]*>|&[a-z0-9#]+;/gi, ' ').replace(/[^\p{L}]/gu, ' ');
		words += `${plain} `;
		for (let i = 0; i <= plain.length; i++) lineOf.push(index);
	});
	const touched = new Set<number>();
	for (const match of words.matchAll(/\bregistered\s+actions?\b/gi)) {
		const first = lineOf[match.index] as number;
		const last = lineOf[match.index + match[0].length - 1] as number;
		for (let i = first; i <= last; i++) touched.add(i);
	}
	return [...touched].sort((x, y) => x - y).map((i) => lines[i] as string);
}

/** The system page whose class table and `dd_core_api` tables the gate also holds to the registry. */
export const SYSTEM_API_PAGE = 'docs/core/system/api.md';

/** The body of the section a heading opens, up to the next heading of the same or a higher level. */
export function sectionBody(page: string, heading: string): string {
	const start = page.indexOf(`${heading}\n`);
	if (start < 0) return '';
	const level = (heading.match(/^#+/) as RegExpMatchArray)[0].length;
	const rest = page.slice(start + heading.length + 1);
	const next = rest.search(new RegExp(`^#{1,${level}} `, 'm'));
	return next < 0 ? rest : rest.slice(0, next);
}

/** The rows of a two-column `| \`key\` | text |` markdown table, in page order. */
export function keyedRows(section: string): Array<{ key: string; text: string }> {
	return [...section.matchAll(/^\| `([^`]+)` \| (.*) \|$/gm)].map((match) => ({
		key: match[1] as string,
		text: match[2] as string,
	}));
}

/**
 * Names in prose shaped like an action: a code span holding a bare lower-case word or a
 * `snake_case` name, and — outside code spans and link targets — any bare `snake_case`
 * word. Registered or not, so a stale list of removed names is caught too; a path, a dotted
 * property or a link anchor is not action-shaped. HONEST LIMIT: a single plain word
 * ("read", "save") outside a code span is prose, not a list, and is not judged.
 */
export function actionShapedSpans(text: string): string[] {
	const spans = [...text.matchAll(/`([^`]+)`/g)]
		.map((match) => match[1] as string)
		.filter((span) => /^[a-z][a-z0-9_]*$/.test(span));
	const prose = text.replace(/`[^`]*`/g, ' ').replace(/\]\([^)]*\)/g, '] ');
	const bare = [...prose.matchAll(/\b[a-z][a-z0-9]*(?:_[a-z0-9]+)+\b/g)].map((match) => match[0]);
	return [...spans, ...bare];
}

/**
 * The body lines of every markdown table in a section that the keyed-row reader does NOT
 * read (header and `| --- |` separator rows excluded) — so a row written with an unquoted key
 * or a trailing space is reported instead of silently skipped.
 */
export function unreadTableRows(section: string): string[] {
	const lines = section.split('\n');
	const unread: string[] = [];
	lines.forEach((line, index) => {
		if (!line.startsWith('|')) return;
		if (/^\|[\s|:-]+\|?\s*$/.test(line)) return; // separator
		if (/^\|[\s|:-]+\|?\s*$/.test(lines[index + 1] ?? '')) return; // header (above a separator)
		if (!/^\| `([^`]+)` \| (.*) \|$/.test(line)) unread.push(line);
	});
	return unread;
}

/** The folder of the class pages: one `<dd_api>.md` per registered class. */
export const API_CLASS_PAGES_DIR = 'docs/api/classes';

/**
 * The actions a class page's `Registered action(s) (…): \`a\`, \`b\`.` line lists, in page
 * order; `null` when the page has no such line. A line that opens that way but does not
 * read as a plain list THROWS: a list nobody can read is not a list that agrees.
 */
export function listedClassActions(page: string): string[] | null {
	const line = page.split('\n').find((candidate) => /^Registered actions?\b/.test(candidate));
	if (line === undefined) return null;
	const list = /^Registered actions? \([^)]*\): ((?:`[a-z0-9_]+`(?:, )?)+)\.(?: |$)/.exec(line);
	if (list === null) throw new Error(`unreadable action list: ${line.slice(0, 120)}`);
	return [...(list[1] as string).matchAll(/`([^`]+)`/g)].map((match) => match[1] as string);
}

/** The actions a class page documents: every `## ` heading that is a bare action name, in page order. */
export function classPageSections(page: string): string[] {
	return [...page.matchAll(/^## ([a-z][a-z0-9_]*)$/gm)].map((match) => match[1] as string);
}

/** A row text that states a session or CSRF rule — the rule lives in the generated index only. */
export function statesGateRule(text: string): boolean {
	return /\b(?:no-login|csrf|exempt)\b/i.test(text);
}

const TABLE_ROW = /^\| `([^`]+)` \| `([^`]+)` \|/;

/** The `(dd_api, action)` pairs a page's generated table documents, in page order. */
export function documentedPairs(page: string): ActionPair[] {
	const region = generatedRegion(page) ?? '';
	const pairs: ActionPair[] = [];
	for (const line of region.split('\n')) {
		const match = TABLE_ROW.exec(line);
		if (match === null || match[1] === 'dd_api') continue;
		pairs.push({ apiClass: match[1] as string, action: match[2] as string });
	}
	return pairs;
}

/** `a` minus `b`, as `dd_api:action` keys, sorted. */
export function pairsMissingFrom(a: readonly ActionPair[], b: readonly ActionPair[]): string[] {
	const inB = new Set(b.map(({ apiClass, action }) => `${apiClass}:${action}`));
	return a
		.map(({ apiClass, action }) => `${apiClass}:${action}`)
		.filter((key) => !inB.has(key))
		.sort();
}
