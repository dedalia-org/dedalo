/**
 * WHAT A READER SEES of a published rich text: HTML tags removed, entities decoded, and a map from
 * each visible character back to the stored source.
 *
 * The excerpts (utils/fragments) and the indexed passage (services/av-indexation) are cut from THIS
 * text and re-escaped with `escapeHtmlText`, so the wire field is always an HTML fragment whose only
 * tag is the `<mark>` this API adds: published markup never reaches a client (SEC7-185), and it is
 * never shown to a reader as literal `<p>` or `&amp;amp;` either. The map keeps `position`, the page
 * and the timecode window exact: they are read on the SOURCE, where the marks are.
 *
 * Dédalo's inline marks (`[TC_…_TC]`, `[page-n-N]`…) are text here: who drops them does it first
 * (timecode stripMarks).
 */

import { HTML_ENTITY_PATTERN, HTML_TAG_PATTERN } from '../constants';

export interface VisibleText {
  readonly text: string;
  /** Source offset of the visible character at `index`. */
  sourceStart(index: number): number;
  /** Source offset just past the visible character before `index` (0 at the start of the text). */
  sourceEnd(index: number): number;
}

/** Tags that end a line for the reader: removed, they leave one space, or two paragraphs join into one word. */
const BREAKING_TAG =
  /^<\/?(?:address|article|aside|blockquote|br|dd|div|dl|dt|figcaption|figure|footer|h[1-6]|header|hr|li|main|ol|p|pre|section|table|tbody|td|tfoot|th|thead|tr|ul)(?![a-z0-9-])/i;

/** The named entities of ISO 8859-1, in code point order from U+00A0. */
const LATIN1_ENTITIES =
  'nbsp iexcl cent pound curren yen brvbar sect uml copy ordf laquo not shy reg macr deg plusmn sup2 sup3 acute micro para middot cedil sup1 ordm raquo frac14 frac12 frac34 iquest ' +
  'Agrave Aacute Acirc Atilde Auml Aring AElig Ccedil Egrave Eacute Ecirc Euml Igrave Iacute Icirc Iuml ETH Ntilde Ograve Oacute Ocirc Otilde Ouml times Oslash Ugrave Uacute Ucirc Uuml Yacute THORN szlig ' +
  'agrave aacute acirc atilde auml aring aelig ccedil egrave eacute ecirc euml igrave iacute icirc iuml eth ntilde ograve oacute ocirc otilde ouml divide oslash ugrave uacute ucirc uuml yacute thorn yuml';

const NAMED_ENTITIES: ReadonlyMap<string, string> = new Map([
  ...LATIN1_ENTITIES.split(' ').map((name, i): [string, string] => [name, String.fromCharCode(0xa0 + i)]),
  ['amp', '&'], ['lt', '<'], ['gt', '>'], ['quot', '"'], ['apos', "'"],
  ['ndash', '–'], ['mdash', '—'], ['lsquo', '‘'], ['rsquo', '’'], ['ldquo', '“'], ['rdquo', '”'],
  ['hellip', '…'], ['bull', '•'], ['euro', '€'],
]);

/** The character(s) of one matched entity; an unknown name stays as written. */
function decodeEntity(entity: string): string {
  const name = entity.slice(1, -1);
  if (!name.startsWith('#')) return NAMED_ENTITIES.get(name) ?? entity;
  const code = /^#x/i.test(name) ? parseInt(name.slice(2), 16) : parseInt(name.slice(1), 10);
  const scalar = code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff);
  return scalar ? String.fromCodePoint(code) : '�';
}

/** Runs of visible text: where each starts there and in the source; `span` = source length of a replaced run, 0 = copied as is. */
class Runs {
  readonly pieces: string[] = [];
  private readonly visible: number[] = [];
  private readonly source: number[] = [];
  private readonly span: number[] = [];
  private length = 0;
  /** A breaking tag read and not yet owed: its space is written only between two visible runs. */
  private gap: { source: number; span: number } | null = null;

  push(piece: string, source: number, span: number): void {
    if (piece === '') return;
    if (this.gap !== null && !this.endsBlank() && !/^\s/.test(piece)) this.add(' ', this.gap.source, this.gap.span);
    this.gap = null;
    this.add(piece, source, span);
  }

  break(source: number, span: number): void {
    this.gap ??= { source, span };
  }

  private add(piece: string, source: number, span: number): void {
    this.pieces.push(piece);
    this.visible.push(this.length);
    this.source.push(source);
    this.span.push(span);
    this.length += piece.length;
  }

  /** Nothing yet, or whitespace: a breaking tag adds no second space. */
  private endsBlank(): boolean {
    const last = this.pieces[this.pieces.length - 1];
    return last === undefined || /\s$/.test(last);
  }

  /** Source offset of visible `index`, or just past it (`after`). */
  at(index: number, after: boolean): number {
    let lo = 0;
    let hi = this.visible.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (this.visible[mid] <= index) lo = mid + 1;
      else hi = mid;
    }
    if (lo === 0) return 0;
    const run = lo - 1;
    if (this.span[run] > 0) return this.source[run] + (after ? this.span[run] : 0);
    return this.source[run] + (index - this.visible[run]) + (after ? 1 : 0);
  }
}

export function visibleText(source: string): VisibleText {
  const runs = new Runs();
  // Rebuilt from `.source`: a shared /g regex carries a mutable `lastIndex` between callers.
  const markup = new RegExp(`(${HTML_TAG_PATTERN.source})|${HTML_ENTITY_PATTERN.source}`, 'gi');
  let cursor = 0;
  for (let match = markup.exec(source); match !== null; match = markup.exec(source)) {
    runs.push(source.slice(cursor, match.index), cursor, 0);
    cursor = match.index + match[0].length;
    if (match[1] === undefined) runs.push(decodeEntity(match[0]), match.index, match[0].length);
    else if (BREAKING_TAG.test(match[0])) runs.break(match.index, match[0].length);
  }
  runs.push(source.slice(cursor), cursor, 0);
  return {
    text: runs.pieces.join(''),
    sourceStart: index => runs.at(index, false),
    sourceEnd: index => (index <= 0 ? 0 : runs.at(index - 1, true)),
  };
}

/** Visible text as HTML text content: only what could open a tag or an entity is escaped. */
export function escapeHtmlText(text: string): string {
  return text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}
