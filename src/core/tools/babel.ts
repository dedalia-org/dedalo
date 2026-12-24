/**
 * THE BABEL (Apertium) TRANSLATION ADAPTER — twin of the PHP
 * `tools/tool_lang/translators/class.babel.php` + `TR::addBabelTagsOnTheFly`
 * (shared/class.TR.php:445-469).
 *
 * Why this is a module of its own and not three lines inside a fetch call: a
 * Dédalo text value is NOT prose. It carries the marks that bind a transcription
 * to its recording — `[TC_00:01:25.627_TC]` timecodes, `[index-…]` pairs,
 * `[person-…]`, `[note-…]`, `[reference-…]`, `[svg|geo|page-…]` — and a machine
 * translator will happily rewrite, reorder or "translate" the text inside them.
 * A mangled timecode does not look broken; it looks like a transcription that no
 * longer lines up with the audio, which is the most expensive kind of damage an
 * oral-history archive can take. So the marks are wrapped in
 * `<apertium-notrans>` before the text leaves the building, and unwrapped on the
 * way back.
 *
 * The pipeline, in order (PHP class.babel.php:79-159, except where 4 and 5 say):
 *   1. wrap every protected mark in `<apertium-notrans>` and `trim()`; a plain-text
 *      value is entity-encoded first, so none of its characters is markup;
 *   2. POST {key, text, direction};
 *   3. screen the RAW body for the known provider-error strings — on a hit the
 *      call FAILS; the body is never a translation;
 *   4. remove the residual `<apertium-notrans>` wrappers and any other element the
 *      engine invented, restoring the protected marks byte-for-byte;
 *   5. decode the entities. PHP decoded BEFORE its `strip_tags`, so a literal `<5 g`
 *      became a tag and cut the value there (RDA-905): tags first, entities after,
 *      and an `html` value keeps `&lt;` `&gt;` `&amp;`, its stored form.
 *
 * Steps 1, 3, 4 and 5 were ALL missing from the TS port (audit 2026-08 §5.6):
 * the raw body — including `Error: Mode …` — was written straight over the
 * target-language slot and reported as a success. Gate:
 * `test/unit/translation_pipeline_native.test.ts`.
 */

import { type MarkShape, replaceMarks } from '../resolve/tr_mark_scan.ts';
import {
	GEO_SHAPE,
	INDEX_IN_SHAPE,
	INDEX_OUT_SHAPE,
	NOTE_SHAPE,
	PAGE_SHAPE,
	PERSON_SHAPE,
	REFERENCE_SHAPE,
	SVG_SHAPE,
	TC_PATTERN,
} from '../resolve/tr_marks.ts';

// ---------------------------------------------------------------------------
// 1. Mark protection (PHP TR::addBabelTagsOnTheFly)
// ---------------------------------------------------------------------------

/**
 * The protected families, in PHP's declaration order (class.TR.php:447-457):
 * indexIn, indexOut, tc, svg, geo, page, person, note, reference (open AND
 * close in one family — exactly PHP's 'reference' branch). The mark shapes are
 * tr_marks.ts's — ONE grammar, scanned linearly (RCD-02b).
 *
 * `lang` and `draw` marks are deliberately ABSENT — PHP does not protect them
 * either, and adding a family here silently changes what an installed Apertium
 * box receives. Any change to this list is a wire change (WC entry), not a tidy-up.
 * ONE PASS PER FAMILY, in this order: a pass sees the wrappers the earlier ones
 * inserted, exactly as PHP's sequential preg_replace did.
 */
const BABEL_PROTECTED_FAMILIES: readonly (MarkShape | RegExp)[] = [
	INDEX_IN_SHAPE,
	INDEX_OUT_SHAPE,
	TC_PATTERN,
	SVG_SHAPE,
	GEO_SHAPE,
	PAGE_SHAPE,
	PERSON_SHAPE,
	NOTE_SHAPE,
	REFERENCE_SHAPE,
];

const notrans = (mark: string): string => `<apertium-notrans>${mark}</apertium-notrans>`;

/**
 * Wrap every Dédalo mark in `<apertium-notrans>` so the engine leaves it alone
 * (PHP TR::addBabelTagsOnTheFly). Prose is untouched.
 */
function addBabelNotransTags(text: string): string {
	let out = text;
	for (const family of BABEL_PROTECTED_FAMILIES) {
		// PHP: preg_replace($pattern, '<apertium-notrans>$0</apertium-notrans>').
		// `String.replace` with a /g regex resets lastIndex itself (the TC family).
		out =
			family instanceof RegExp
				? out.replace(family, notrans)
				: replaceMarks(out, family, (match) => notrans(match.mark));
	}
	return out;
}

// ---------------------------------------------------------------------------
// 3. The provider-error screen (PHP class.babel.php:134-140)
// ---------------------------------------------------------------------------

/**
 * Babel answers a plain-text error with HTTP 200. These substrings, anywhere in
 * the body, mean the response is an ERROR — never a translation. PHP's list,
 * verbatim; `Sorry. Quota exceeded` is screened one layer up (tool_lang's own
 * check, ported in translation.ts::translateItems).
 */
export const BABEL_INVALID_RESPONSES: readonly string[] = [
	'Error: Mode',
	'Error. You need authorization',
];

/**
 * The provider error carried by a raw body, or null when the body is a
 * translation. PHP builds `'Trigger Error: [translate] '.$result`; the caller
 * truncates it (tool_lang:270).
 */
export function babelErrorIn(rawResult: string): string | null {
	for (const marker of BABEL_INVALID_RESPONSES) {
		if (rawResult.includes(marker)) return `Trigger Error: [translate] ${rawResult}`;
	}
	return null;
}

// ---------------------------------------------------------------------------
// 4. html_entity_decode(ENT_COMPAT, 'UTF-8') — PHP's HTML 4.01 table
// ---------------------------------------------------------------------------

/**
 * The HTML 4.01 named-entity table PHP decodes against (Latin-1 + special +
 * symbol blocks). Stored as one compact `name:codepoint` string so the table
 * reads as DATA, not as 250 lines of code.
 *
 * `&apos;` is absent ON PURPOSE: HTML 4.01 never defined it, so PHP leaves it
 * literal — and so do we.
 */
const HTML401_ENTITIES_SOURCE =
	'quot:34,amp:38,lt:60,gt:62,' +
	'nbsp:160,iexcl:161,cent:162,pound:163,curren:164,yen:165,brvbar:166,sect:167,uml:168,' +
	'copy:169,ordf:170,laquo:171,not:172,shy:173,reg:174,macr:175,deg:176,plusmn:177,sup2:178,' +
	'sup3:179,acute:180,micro:181,para:182,middot:183,cedil:184,sup1:185,ordm:186,raquo:187,' +
	'frac14:188,frac12:189,frac34:190,iquest:191,Agrave:192,Aacute:193,Acirc:194,Atilde:195,' +
	'Auml:196,Aring:197,AElig:198,Ccedil:199,Egrave:200,Eacute:201,Ecirc:202,Euml:203,Igrave:204,' +
	'Iacute:205,Icirc:206,Iuml:207,ETH:208,Ntilde:209,Ograve:210,Oacute:211,Ocirc:212,Otilde:213,' +
	'Ouml:214,times:215,Oslash:216,Ugrave:217,Uacute:218,Ucirc:219,Uuml:220,Yacute:221,THORN:222,' +
	'szlig:223,agrave:224,aacute:225,acirc:226,atilde:227,auml:228,aring:229,aelig:230,ccedil:231,' +
	'egrave:232,eacute:233,ecirc:234,euml:235,igrave:236,iacute:237,icirc:238,iuml:239,eth:240,' +
	'ntilde:241,ograve:242,oacute:243,ocirc:244,otilde:245,ouml:246,divide:247,oslash:248,' +
	'ugrave:249,uacute:250,ucirc:251,uuml:252,yacute:253,thorn:254,yuml:255,' +
	'OElig:338,oelig:339,Scaron:352,scaron:353,Yuml:376,fnof:402,circ:710,tilde:732,' +
	'Alpha:913,Beta:914,Gamma:915,Delta:916,Epsilon:917,Zeta:918,Eta:919,Theta:920,Iota:921,' +
	'Kappa:922,Lambda:923,Mu:924,Nu:925,Xi:926,Omicron:927,Pi:928,Rho:929,Sigma:931,Tau:932,' +
	'Upsilon:933,Phi:934,Chi:935,Psi:936,Omega:937,alpha:945,beta:946,gamma:947,delta:948,' +
	'epsilon:949,zeta:950,eta:951,theta:952,iota:953,kappa:954,lambda:955,mu:956,nu:957,xi:958,' +
	'omicron:959,pi:960,rho:961,sigmaf:962,sigma:963,tau:964,upsilon:965,phi:966,chi:967,psi:968,' +
	'omega:969,thetasym:977,upsih:978,piv:982,' +
	'ensp:8194,emsp:8195,thinsp:8201,zwnj:8204,zwj:8205,lrm:8206,rlm:8207,ndash:8211,mdash:8212,' +
	'lsquo:8216,rsquo:8217,sbquo:8218,ldquo:8220,rdquo:8221,bdquo:8222,dagger:8224,Dagger:8225,' +
	'bull:8226,hellip:8230,permil:8240,prime:8242,Prime:8243,lsaquo:8249,rsaquo:8250,oline:8254,' +
	'frasl:8260,euro:8364,image:8465,weierp:8472,real:8476,trade:8482,alefsym:8501,larr:8592,' +
	'uarr:8593,rarr:8594,darr:8595,harr:8596,crarr:8629,lArr:8656,uArr:8657,rArr:8658,dArr:8659,' +
	'hArr:8660,forall:8704,part:8706,exist:8707,empty:8709,nabla:8711,isin:8712,notin:8713,' +
	'ni:8715,prod:8719,sum:8721,minus:8722,lowast:8727,radic:8730,prop:8733,infin:8734,ang:8736,' +
	'and:8743,or:8744,cap:8745,cup:8746,int:8747,there4:8756,sim:8764,cong:8773,asymp:8776,' +
	'ne:8800,equiv:8801,le:8804,ge:8805,sub:8834,sup:8835,nsub:8836,sube:8838,supe:8839,' +
	'oplus:8853,otimes:8855,perp:8869,sdot:8901,lceil:8968,rceil:8969,lfloor:8970,rfloor:8971,' +
	'lang:9001,rang:9002,loz:9674,spades:9824,clubs:9827,hearts:9829,diams:9830';

const HTML401_ENTITIES: ReadonlyMap<string, string> = new Map(
	HTML401_ENTITIES_SOURCE.split(',').map((entry) => {
		const [name, code] = entry.split(':');
		return [name as string, String.fromCodePoint(Number(code))] as const;
	}),
);

/** The single quote, which ENT_COMPAT deliberately leaves encoded. */
const SINGLE_QUOTE_CODEPOINT = 39;

/**
 * `html_entity_decode($text, ENT_COMPAT, 'UTF-8')` twin.
 *
 * ENT_COMPAT decodes the DOUBLE quote and leaves the SINGLE one alone — both as
 * `&apos;`/`&#39;`/`&#039;` — because a decoded apostrophe would break the
 * single-quoted locator payloads Dédalo marks carry. Unknown entities are left
 * verbatim, exactly like PHP. One pass only: `&amp;quot;` decodes to `&quot;`,
 * never to `"`.
 */
export function decodeBabelEntities(text: string): string {
	return text.replace(
		/&(#[0-9]+|#[xX][0-9a-fA-F]+|[a-zA-Z][a-zA-Z0-9]*);/g,
		(full, ref: string) => {
			if (ref.startsWith('#')) {
				const code =
					ref[1] === 'x' || ref[1] === 'X'
						? Number.parseInt(ref.slice(2), 16)
						: Number.parseInt(ref.slice(1), 10);
				if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff) return full;
				if (code === SINGLE_QUOTE_CODEPOINT) return full; // ENT_COMPAT
				// Surrogate halves are not valid characters; PHP rejects them too.
				if (code >= 0xd800 && code <= 0xdfff) return full;
				return String.fromCodePoint(code);
			}
			return HTML401_ENTITIES.get(ref) ?? full;
		},
	);
}

// ---------------------------------------------------------------------------
// 5. The provider's tags — removed BEFORE any entity is decoded (RDA-905)
// ---------------------------------------------------------------------------

/**
 * What the text IS, from the component's declared render class: `html` is markup
 * (a literal `<` is stored as `&lt;`), `text` is plain characters (a literal `<`
 * is stored as itself, and no character is markup).
 */
export type BabelTextFormat = 'html' | 'text';

/** The inline markup a transcription legitimately carries. */
const BABEL_ALLOWED_TAGS: ReadonlySet<string> = new Set(['p', 'br', 'strong', 'em']);

/** The wrapper this module adds, and the HTML element names an engine may invent. */
const BABEL_KNOWN_TAGS: ReadonlySet<string> = new Set(
	(
		'apertium-notrans a abbr address area article aside audio b base bdi bdo big blockquote body br ' +
		'button canvas caption center cite code col colgroup data datalist dd del details dfn dialog div ' +
		'dl dt em embed fieldset figcaption figure font footer form h1 h2 h3 h4 h5 h6 head header hr html ' +
		'i iframe img input ins kbd label legend li link main map mark math menu meta meter nav noscript ' +
		'object ol optgroup option output p param picture pre progress q rp rt ruby s samp script section ' +
		'select small source span strike strong style sub summary sup svg table tbody td template textarea ' +
		'tfoot th thead time title tr track tt u ul var video wbr'
	).split(' '),
);

/**
 * The name a raw tag opens or closes, lower case, or '' when it has none. A name runs as
 * HTML reads it (`o:p`, `st1:place`: the Word markup old records hold); a declaration
 * (`<![endif]>`, `<?xml … >`) is named by its mark.
 */
function tagName(tag: string): string {
	const name = /^<\/?(?:([a-zA-Z][^\s/<>&]*)[\s/>]|([!?]))/.exec(tag);
	return (name?.[1] ?? name?.[2] ?? '').toLowerCase();
}

/** The names behind each opener of `pattern` (its group 1), lower case. */
function namesIn(text: string, pattern: RegExp): Set<string> {
	const names = new Set<string>();
	for (const match of text.matchAll(pattern)) names.add((match[1] as string).toLowerCase());
	return names;
}

/** Element names the sent text held as raw markup, and those it held as escaped characters. */
function sentNames(sent: string): { markup: Set<string>; literal: Set<string> } {
	const markup = namesIn(sent, /<\/?([a-zA-Z][^\s/<>&]*|[!?])/g);
	const escaped = namesIn(sent, /&lt;\/?([a-zA-Z][^\s/<>&]*|[!?])/g);
	return { markup, literal: new Set([...escaped].filter((name) => !markup.has(name))) };
}

/** Drop every whole `<!-- … -->`, a `>` inside it included. */
function dropComments(text: string): string {
	let out = '';
	let index = 0;
	for (;;) {
		const open = text.indexOf('<!--', index);
		const close = open === -1 ? -1 : text.indexOf('-->', open + 4);
		if (close === -1) return out + text.slice(index);
		out += text.slice(index, open);
		index = close + 3;
	}
}

/**
 * Walk the raw `<…>` runs of `text`, in linear time. `onTag` answers what
 * replaces one; `null` means "this `<` is a character", and it is then written as
 * `literal` and the scan resumes right after it. Nothing is ever dropped because
 * a `>` is missing: an unterminated `<` is a character too.
 */
function mapRawTags(text: string, literal: string, onTag: (tag: string) => string | null): string {
	let out = '';
	let index = 0;
	let gt = -1;
	for (let lt = text.indexOf('<'); lt !== -1; lt = text.indexOf('<', index)) {
		out += text.slice(index, lt);
		if (gt < lt) gt = text.indexOf('>', lt + 1);
		// no '>' after this '<' means none after any later one either
		if (gt === -1) return out + text.slice(lt).replaceAll('<', literal);
		const tag = text.slice(lt, gt + 1);
		const mapped = onTag(tag);
		out += mapped ?? literal;
		index = mapped === null ? lt + 1 : gt + 1;
	}
	return out + text.slice(index);
}

/**
 * Drop the residual `<apertium-notrans>` wrappers and every other element the
 * engine invented; keep the allowlisted inline HTML of an `html` value.
 *
 * ONLY AN ELEMENT IS A TAG. PHP's `strip_tags` takes any `<` followed by a
 * character for one, up to the next `>` or to the END of the value: `<5 g`,
 * `<1900` or `<unknown mint>` cut the text there, and the cut value was saved over
 * the target language as a success (RDA-905). A `<` that opens neither a known
 * element nor one the sent text held is a character and stays: as `&lt;` in an
 * `html` value, as itself in a `text` one.
 */
export function sanitizeBabelResult(
	result: string,
	format: BabelTextFormat = 'html',
	sent = '',
): string {
	const allowed = format === 'html' ? BABEL_ALLOWED_TAGS : new Set<string>();
	const { markup, literal } = sentNames(sent);
	// a comment that left as escaped characters comes back as characters
	const body = sent.includes('&lt;!--') ? result : dropComments(result);
	return mapRawTags(body, format === 'html' ? '&lt;' : '<', (tag) => {
		const name = tagName(tag);
		// a `<b>` that left as escaped characters comes back as characters
		if (literal.has(name)) return null;
		if (allowed.has(name)) return tag;
		return BABEL_KNOWN_TAGS.has(name) || markup.has(name) ? '' : null;
	});
}

/** An escape of an escape (`&amp;lt;`), which only a second encoding produces. */
const DOUBLE_ESCAPE = /&amp;(?:amp|lt|gt|quot|#[0-9]+);/;

/**
 * Undo ONE whole-body encoding, when the service applied one to its answer: it
 * holds escapes of escapes the sent text did not have, or an element of the sent
 * text came back with its `<` escaped. Judged against what was SENT, so a curator's
 * literal `&lt;` is never read as the service's, not even when the service dropped
 * every tag it was sent.
 */
function undoTransportEncoding(sent: string, answer: string): string {
	const twice = DOUBLE_ESCAPE.test(answer) && !DOUBLE_ESCAPE.test(sent);
	const tagsEscaped =
		!answer.includes('<') &&
		[...sentNames(sent).markup].some((name) => answer.toLowerCase().includes(`&lt;${name}`));
	return twice || tagsEscaped ? decodeBabelEntities(answer) : answer;
}

/** The markup characters, whose escape IS the stored form of an `html` value. */
const MARKUP_ESCAPE = /&(?:amp|lt|gt|#0*(?:38|60|62)|#[xX]0*(?:26|3[cCeE]));/g;

/** Decode an answer to the stored form of its format, markup already removed. */
function decodeForFormat(text: string, format: BabelTextFormat): string {
	if (format === 'text') {
		// ONE pass, the apostrophe ENT_COMPAT leaves included: `text` has no quoted locators
		return text
			.split(/(&(?:apos|#0*39|#[xX]0*27);)/)
			.map((part, index) => (index % 2 === 1 ? "'" : decodeBabelEntities(part)))
			.join('');
	}
	let out = '';
	let index = 0;
	for (const match of text.matchAll(MARKUP_ESCAPE)) {
		out += decodeBabelEntities(text.slice(index, match.index)) + match[0];
		index = match.index + match[0].length;
	}
	return out + decodeBabelEntities(text.slice(index));
}

/** The body text of one request: a `text` value travels escaped, so no character of it is markup. */
export function babelRequestText(text: string, format: BabelTextFormat = 'html'): string {
	const markup =
		format === 'text'
			? text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
			: text;
	return addBabelNotransTags(markup).trim();
}

/**
 * The whole post-processing half: error screen, then the engine's tags, then the
 * entities — in that order, so an escaped `<` is never read as a tag. Returns
 * `{ ok:false, msg }` when the body is a provider error, so a caller CANNOT
 * accidentally persist it. `sent` is the text `babelRequestText` built.
 */
export function processBabelResponse(
	rawResult: string,
	format: BabelTextFormat = 'html',
	sent = '',
): { ok: true; value: string } | { ok: false; msg: string } {
	const error = babelErrorIn(rawResult);
	if (error !== null) return { ok: false, msg: error };
	const answer = undoTransportEncoding(sent, rawResult);
	return { ok: true, value: decodeForFormat(sanitizeBabelResult(answer, format, sent), format) };
}

/** For the gates only (engineering/CONVENTIONS.md §3). */
export const __test = { addBabelNotransTags };
