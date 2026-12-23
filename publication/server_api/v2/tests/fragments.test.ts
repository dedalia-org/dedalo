import { describe, expect, test } from 'bun:test';
import { MAX_FRAGMENT_TERMS, MAX_SCAN_LENGTH, MAX_TERM_LENGTH } from '../src/constants';
import { ValidationError } from '../src/errors';
import { extractTranscriptionFragment, tagPassage } from '../src/services/av-indexation.service';
import { extractFragments, extractPreviewFragments, pageAtPosition, splitTerms } from '../src/utils/fragments';
import { escapeHtmlText, visibleText } from '../src/utils/visible-text';

describe('splitTerms', () => {
  test('splits on whitespace', () => {
    expect(splitTerms('guerra  civil\trefugio')).toEqual(['guerra', 'civil', 'refugio']);
  });

  test('caps the number of terms', () => {
    const terms = Array.from({ length: MAX_FRAGMENT_TERMS + 5 }, (_, i) => `t${i}`).join(' ');
    expect(splitTerms(terms).length).toBe(MAX_FRAGMENT_TERMS);
  });

  test('rejects oversized terms', () => {
    expect(() => splitTerms('a'.repeat(MAX_TERM_LENGTH + 1))).toThrow(ValidationError);
  });
});

describe('extractFragments', () => {
  const text = 'Lorem ipsum guerra dolor sit amet, consectetur guerra adipiscing elit.';

  test('finds and highlights occurrences with context', () => {
    const fragments = extractFragments(text, 'guerra', 20, 5);
    expect(fragments.length).toBe(2);
    expect(fragments[0].text).toContain('<mark>guerra</mark>');
    expect(fragments[0].position).toBe(text.indexOf('guerra'));
  });

  test('respects maxOccurrences', () => {
    const fragments = extractFragments(text, 'guerra', 20, 1);
    expect(fragments.length).toBe(1);
  });

  test('adds ellipses for truncated context', () => {
    const fragments = extractFragments(text, 'consectetur', 10, 1);
    expect(fragments[0].text.startsWith('...')).toBe(true);
    expect(fragments[0].text.endsWith('...')).toBe(true);
  });

  test('matches case-insensitively', () => {
    const fragments = extractFragments('GUERRA total', 'guerra', 20, 1);
    expect(fragments.length).toBe(1);
  });

  test('regex special characters in terms are matched literally', () => {
    const fragments = extractFragments('price (a+b) here', '(a+b)', 20, 1);
    expect(fragments.length).toBe(1);
    expect(fragments[0].text).toContain('<mark>(a+b)</mark>');
  });

  test('does not scan beyond MAX_SCAN_LENGTH', () => {
    const big = 'x'.repeat(MAX_SCAN_LENGTH) + ' needle';
    const fragments = extractFragments(big, 'needle', 20, 1);
    expect(fragments.length).toBe(0);
  });

  test('returns empty for no matches', () => {
    expect(extractFragments(text, 'zzznothing', 20, 3)).toEqual([]);
  });
});

/** G3-R7-publication#4-3: what a reader of a published RICH text gets (WC-2026-12-22-publication-api-v2-excerpt-html). */
describe('excerpts of editor HTML', () => {
  const html = '<p>Museo &amp; guerra [TC_00:01:02.000_TC] civil</p><p>L&#39;h&ocirc;me d&rsquo;<strong>avui</strong>&nbsp;x</p>';

  test('tags are gone, entities are characters, and only & < > are escaped', () => {
    expect(extractFragments(html, 'guerra', 320, 1)[0].text).toBe(
      "Museo &amp; <mark>guerra</mark> [TC_00:01:02.000_TC] civil L'hôme d’avui\u00a0x",
    );
    expect(extractFragments('1 &lt; 2 &gt; 0', '2', 320, 1)[0].text).toBe('1 &lt; <mark>2</mark> &gt; 0');
  });

  test('a term is found as it reads, across an entity or an inline tag', () => {
    expect(extractFragments(html, "l'hôme", 320, 1)[0].text).toContain("<mark>L'hôme</mark>");
    expect(extractFragments('ob<em>ra</em> A&amp;B', 'obra', 320, 1)[0].text).toBe('<mark>obra</mark> A&amp;B');
    expect(extractFragments('ob<em>ra</em> A&amp;B', 'a&b', 320, 1)[0].text).toBe('obra <mark>A&amp;B</mark>');
    expect(extractFragments('A&amp;B', 'amp', 320, 1)).toEqual([]); // not a word of the text
  });

  test('position, start and end stay offsets of the SOURCE', () => {
    for (const word of ['guerra', 'civil', 'avui', 'x']) {
      const [found] = extractFragments(html, word, 10, 1);
      expect(html.slice(found.position, found.position + word.length)).toBe(word);
      // re-reading the window the offsets name gives the excerpt back
      const window = visibleText(html.slice(found.start, found.end)).text;
      expect(found.text.replaceAll(/<\/?mark>|^\.\.\.|\.\.\.$/g, '')).toBe(escapeHtmlText(window));
    }
    expect(pageAtPosition(`[page-n-1]<p>a</p>[page-n-2]<p>b &amp; guerra</p>`, extractFragments('[page-n-1]<p>a</p>[page-n-2]<p>b &amp; guerra</p>', 'guerra', 10, 1)[0].position)).toBe(2);
  });

  test('the indexed passage is served the same way (one transcription, one text at both AV doors)', () => {
    const whole = extractTranscriptionFragment(html, 0, 0);
    expect(whole).toBe("Museo &amp; guerra civil L'hôme d’avui x");
    const excerpt = extractFragments(html, 'guerra', 1000, 1)[0].text;
    expect(excerpt.replaceAll(/<\/?mark>|\[TC_[^\]]*\]/g, '').replaceAll(/\s+/g, ' ')).toBe(whole);
  });

  test('a long passage is one line and escaped, whatever step its blanks and signs fall on (RDA-787)', () => {
    const long = ` ${'a \n <p>b&nbsp;&amp;</p>&lt;'.repeat(2000)}${' '.repeat(9000)}z `;
    expect(extractTranscriptionFragment(long, 0, 0)).toBe(
      escapeHtmlText(visibleText(long).text.replace(/\s+/g, ' ').trim()),
    );
  });

  test('entities: numeric, unknown and invalid ones', () => {
    expect(visibleText('&#233;&#xE9;&eacute;&yuml;&shy;&foo;&#0;&#xD800;').text).toBe('éééÿ\u00ad&foo;\ufffd\ufffd');
  });
});

describe('pageAtPosition', () => {
  test('returns the last page tag before the position', () => {
    const text = '[page-n-1] aaa [page-n-2] bbb ccc';
    expect(pageAtPosition(text, text.indexOf('bbb'))).toBe(2);
    expect(pageAtPosition(text, text.indexOf('aaa'))).toBe(1);
  });

  test('returns undefined when no page tag precedes', () => {
    expect(pageAtPosition('no tags here', 5)).toBeUndefined();
  });
});

// RDA-475: published markup that removing a tag would reassemble, through both indexation cuts.
describe('the indexed passage never carries a tag', () => {
  const HOSTILE = [
    '<im<b>g src=x onerror=alert(1)>',
    `<img src=x onerror=alert(1) title="${'x'.repeat(2000)}">`,
    '<b title="[index-n-1]<im<i>g src=x onerror=alert(1)>[/index-n-1]">x</b>',
    '&lt;img src=x onerror=alert(1)&gt;',
  ];
  test.each(HOSTILE)('%s', (html) => {
    const marked = html.includes('[index-n-1]') ? html : `[index-n-1]a ${html} b[/index-n-1]`;
    expect(tagPassage(marked, 1)?.text).not.toMatch(/[<>]/);
    expect(extractTranscriptionFragment(`[TC_00:00:01.000_TC]${html}[TC_00:00:09.000_TC]`, 1, 9)).not.toMatch(/[<>]/);
    expect(extractTranscriptionFragment(html, 0, 0)).not.toMatch(/[<>]/);
  });
});

// RDA-513: the preview looks for the words `q` searches for, not for its operators.
describe('extractPreviewFragments reads the boolean operators', () => {
  const text = 'durante la guerra civil en Madrid';
  const marked = (q: string) => [...new Set(extractPreviewFragments(text, q, 320, 3).flatMap(f => [...f.text.matchAll(/<mark>(.*?)<\/mark>/g)].map(m => m[1])))];
  test.each([
    ['+guerra civil', ['guerra', 'civil']],
    ['"guerra civil"', ['guerra civil']],
    ['guerr*', ['guerra']],
    ['guerr', []],
    ['guerra, (civil)', ['guerra', 'civil']],
    ['+guerra -civil', ['guerra']],
    ['+(guerra <civil) -(Madrid en)', ['guerra', 'civil']],
    ['-(a (guerra)) Madrid', ['Madrid']],
  ])('%s', (q, words) => {
    expect(marked(q)).toEqual(words);
  });
  test('a phrase is found across the white space of the text', () => {
    expect(extractPreviewFragments('guerra\n civil', '"guerra civil"', 320, 3)).toHaveLength(1);
  });

  // RDA-843: the words that made the row match — whole, as the index finds them.
  const marks = (source: string, q: string, chars = 320) =>
    extractPreviewFragments(source, q, chars, 3).map(f => [f.position, [...f.text.matchAll(/<mark>(.*?)<\/mark>/g)].map(m => m[1])]);
  test('a word inside longer words takes no excerpt from the word itself', () => {
    const coast = 'El marido de Marta marchó en marzo hacia el mar de Málaga.';
    expect(marks(coast, 'mar')).toEqual([[coast.indexOf('mar de'), ['mar']]]);
    // nor does the edge of an excerpt make a word of a piece of one
    expect(marks('fumar mar marido', 'mar', 8)).toEqual([[6, ['mar']]]);
  });
  test('word* marks the full word found', () => {
    expect(marks('los guerrilleros', 'guerr*')).toEqual([[4, ['guerrilleros']]]);
  });
  test.each([
    ['malaga', 'en Málaga,', 'Málaga'],
    ['malaga', 'en Ma\u0301laga,', 'Ma\u0301laga'],
    ['MÁLAGA', 'en malaga', 'malaga'],
    ['espana*', 'los Españas', 'Españas'],
    ['αθηνα', 'στην Αθήνα', 'Αθήνα'],
    ['हिन्दी', 'यह हिन्दी है', 'हिन्दी'],
    ['ירושלים', 'אל יְרוּשָׁלַיִם', 'יְרוּשָׁלַיִם'],
    ['c++', 'en c y d', 'c'],
    ['uno,guerra', 'la guerra', 'guerra'],
    ['"guerra civil"', 'la guerra, civil', 'guerra, civil'],
  ])('%s is found in "%s", accents aside', (q, source, found) => {
    expect(marks(source, q)).toEqual([[source.indexOf(found), [found]]]);
  });
  test('a word of accents alone marks nothing', () => {
    expect(marks('la guerra', '\u0301\u0301')).toEqual([]);
  });
  test('a vowel sign is not an accent: another word is another word', () => {
    expect(marks('यह हन्द है', 'हिन्दी')).toEqual([]);
  });
  test('the fragment endpoints still look for literal text, inside words too', () => {
    expect(extractFragments('fumar Málaga', 'mar', 320, 3).map(f => f.position)).toEqual([2]);
    expect(extractFragments('fumar Málaga', 'malaga', 320, 3)).toEqual([]);
  });
});
