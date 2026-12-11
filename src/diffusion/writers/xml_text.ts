/**
 * THE XML escaper of the publication writers (RCY-243 / RCX-199) — the ONE
 * function the xml writer (element text) and the rdf/xml serialiser (element
 * text AND attribute values) both escape through, so a rule added here holds
 * for every XML byte diffusion publishes.
 *
 * Two jobs, in this order:
 * 1. XML 1.0 `Char` (§2.2): `#x9 | #xA | #xD | [#x20-#xD7FF] | [#xE000-#xFFFD]
 *    | [#x10000-#x10FFFF]`. Everything else — the C0 controls but tab/LF/CR
 *    (a Word vertical tab U+000B is the common one), U+FFFE/U+FFFF and a lone
 *    surrogate — cannot appear in a well-formed document even as a character
 *    reference, and one such char makes every conforming parser reject the
 *    record file AND the merged feed. It is replaced by U+FFFD (PHP
 *    htmlspecialchars ENT_DISALLOWED's rule: the loss stays visible, the
 *    words on either side stay apart).
 * 2. The markup escapes: `& < >`, plus `"` when `quote` (PHP htmlspecialchars
 *    ENT_COMPAT — EasyRdf escapes every value and attribute so; never `'`).
 */

/** XML-1.0-illegal code points (with `u`, a PAIRED surrogate is one legal code point). */
// biome-ignore lint/suspicious/noControlCharactersInRegex: matching the XML-illegal control characters IS the point — this replaces them
const XML_ILLEGAL_CHAR = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\uD800-\uDFFF\uFFFE\uFFFF]/gu;

/** The replacement of an XML-illegal code point. */
export const XML_ILLEGAL_REPLACEMENT = '\uFFFD';

/** `value` escaped for an XML text node (`quote` = also `"`, for attributes / EasyRdf). */
export function escapeXml(value: string, quote: boolean): string {
	const legal = value.replace(XML_ILLEGAL_CHAR, XML_ILLEGAL_REPLACEMENT);
	const escaped = legal.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
	return quote ? escaped.replace(/"/g, '&quot;') : escaped;
}
