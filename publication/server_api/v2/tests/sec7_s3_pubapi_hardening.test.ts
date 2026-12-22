/**
 * Wave S3-12 (B09_pubapi_v2) regression tests: SEC7-175..187
 */
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { handler } from '../src/app';
import { MAX_FILTER_VALUE_LENGTH, MAX_OFFSET, MAX_TIPO_LENGTH } from '../src/constants';
import { DOCS_CONTENT_SECURITY_POLICY } from '../src/routes/docs';
import { canonicalRoutePath } from '../src/utils/base-path';
import { extractFragments, previewTerms, splitTerms } from '../src/utils/fragments';
import { buildWhere, parseFilterParams } from '../src/utils/query-params';
import { mediaUrl, subtitlesWindowUrl } from '../src/utils/timecode';
import {
  avIndexationParamsSchema,
  boundedTipo,
  clampOffset,
  fulltextQueryComplexityError,
} from '../src/validators';

const V2_ROOT = join(import.meta.dir, '..');
const read = (rel: string) => readFileSync(join(V2_ROOT, rel), 'utf8');

describe('SEC7-175 & SEC7-182: filter value lengths and finite numeric range operands', () => {
  test('rejects oversized non-LIKE filter values and IN elements', () => {
    const big = 'a'.repeat(MAX_FILTER_VALUE_LENGTH + 1);
    expect(() =>
      parseFilterParams(new URLSearchParams([['filter[title]', big]])),
    ).toThrow(/max length/);
    expect(() =>
      parseFilterParams(new URLSearchParams([['filter[code][in]', `ok|${big}`]])),
    ).toThrow(/max length/);
    expect(() =>
      buildWhere([{ field: 'title', operator: 'eq', values: [big] }]),
    ).toThrow(/max length/);
  });

  test('keeps 309+ digit numeric range operand as raw string instead of Infinity', () => {
    const huge = '9'.repeat(320);
    const { params } = buildWhere([{ field: 'year', operator: 'gt', values: [huge] }]);
    expect(params[0]).toBe(huge);
    expect(typeof params[0]).toBe('string');
  });
});

describe('SEC7-177: canonical route path normalization', () => {
  test('collapses duplicate and trailing slashes identically to router', () => {
    expect(canonicalRoutePath('/health/', '')).toBe('/health');
    expect(canonicalRoutePath('//health', '')).toBe('/health');
    expect(canonicalRoutePath('/batch/', '')).toBe('/batch');
    expect(canonicalRoutePath('//batch///', '')).toBe('/batch');
    expect(canonicalRoutePath('/', '')).toBe('/');
  });
});

describe('SEC7-178 & SEC7-179: deadlines and baseline security headers', () => {
  test('app emits nosniff, X-Frame-Options, Referrer-Policy; docs CSP sets frame-ancestors none', async () => {
    const res = await handler(new Request('http://localhost/health/'));
    expect(res.headers.get('X-Content-Type-Options')).toBe('nosniff');
    expect(res.headers.get('X-Frame-Options')).toBe('DENY');
    expect(res.headers.get('Referrer-Policy')).toBe('no-referrer');
    // SEC7-177: trailing slash /health/ must NOT receive ETag/Cache-Control.
    expect(res.headers.get('ETag')).toBeNull();
    expect(DOCS_CONTENT_SECURITY_POLICY).toContain("frame-ancestors 'none'");
  });

  test('nginx config and MCP server wiring match contract', () => {
    const nginx = read('nginx/dedalo_api.conf');
    expect((nginx.match(/X-Content-Type-Options "nosniff" always;/g) ?? []).length).toBeGreaterThanOrEqual(3);
    expect((nginx.match(/X-Frame-Options "DENY" always;/g) ?? []).length).toBeGreaterThanOrEqual(3);
    const mcp = read('src/mcp/server.ts');
    expect(mcp).toContain('untilRequestDeadline(req.clone().text()');
    expect(mcp).toContain('throw new TimeoutError()');
    const timeout = read('src/middleware/timeout.ts');
    expect(timeout).toContain('if (isStreamingPath(req) || isBatchPath(req)) return withRequestDeadline(deadline, run);');
  });
});

describe('SEC7-180: resolve_relations post-expansion cardinality & LOB rejection', () => {
  test('source re-checks cardinality after withImpliedPrefixes and rejects LOB types', () => {
    const src = read('src/services/resolve.service.ts');
    expect(src).toContain('withImpliedPrefixes(parseRelationMap(relationMapRaw));\n  // SEC7-180');
    expect(src).toContain("assertResolveCardinality(relationMap, 'resolve_relations');");
    expect(src).toContain('LOB_MATCH_TYPES.has(colInfo.type.toLowerCase())');
  });
});

describe('SEC7-181 & SEC7-184: boundedTipo and clampOffset', () => {
  test('boundedTipo enforces length and ontology grammar', () => {
    expect(boundedTipo.safeParse('rsc167').success).toBe(true);
    expect(boundedTipo.safeParse('a'.repeat(MAX_TIPO_LENGTH + 1)).success).toBe(false);
    expect(boundedTipo.safeParse('bad tipo!').success).toBe(false);
    expect(
      avIndexationParamsSchema.safeParse({ section_id: 1, section_tipo: 'x'.repeat(MAX_TIPO_LENGTH + 1) }).success,
    ).toBe(false);
  });

  test('clampOffset clamps upper bound to MAX_OFFSET', () => {
    expect(clampOffset(MAX_OFFSET + 5000)).toBe(MAX_OFFSET);
    expect(clampOffset(-5)).toBe(0);
    expect(clampOffset(100)).toBe(100);
  });
});

describe('SEC7-183 & SEC7-185: fragment deduplication, scan budget, HTML escaping', () => {
  test('deduplicates terms case-insensitively and enforces cumulative scan budget', () => {
    expect(splitTerms('War war WAR peace')).toEqual(['War', 'peace']);
    expect(previewTerms('Foo foo FOO bar')).toEqual(['Foo', 'bar']);
    const budget = { remainingChars: 10 };
    const text = 'hello world hello world hello world';
    expect(extractFragments(text, 'world', 10, 1, budget)).toEqual([]);
    expect(budget.remainingChars).toBeLessThanOrEqual(0);
  });

  test('HTML-escapes raw markup before slicing and applying <mark>', () => {
    const payload = '<img src=x onerror=alert(1)> guerra <script>alert(2)</script>';
    const [frag] = extractFragments(payload, 'guerra', 100, 1);
    expect(frag.text).toContain('<mark>guerra</mark>');
    expect(frag.text).not.toContain('<img');
    expect(frag.text).not.toContain('<script>');
    expect(frag.text).toContain('&lt;img src=x onerror=alert(1)&gt;');
    // SEC7-185 delta fix: highlighting never splits HTML entities (&amp;, &lt;).
    const [ampFrag] = extractFragments('a & b', 'a', 40, 2);
    expect(ampFrag.text).toBe('<mark>a</mark> &amp; b');
    const [ltFrag] = extractFragments('filter < 1', 'lt', 40, 2);
    expect(ltFrag.text).toBe('fi<mark>lt</mark>er &lt; 1');
  });
});

describe('SEC7-186: FULLTEXT boolean query complexity', () => {
  test('rejects excessive terms, short wildcards, deep parens, and unbalanced syntax', () => {
    expect(fulltextQueryComplexityError('+guerra -civil')).toBeNull();
    expect(fulltextQueryComplexityError('guerr*')).toBeNull();
    expect(fulltextQueryComplexityError('ιστ*')).toBeNull();
    expect(fulltextQueryComplexityError('ист*')).toBeNull();
    expect(fulltextQueryComplexityError('تار*')).toBeNull();
    expect(fulltextQueryComplexityError('a*')).toMatch(/prefix/i);
    expect(fulltextQueryComplexityError('((((a))))')).toMatch(/depth/i);
    expect(fulltextQueryComplexityError('a b c d e f g h i j k l m n o p q r s t u')).toMatch(/term/i);
    expect(fulltextQueryComplexityError('ab* cd* ef* gh* ij* kl* mn*')).toMatch(/wildcard/i);
    expect(fulltextQueryComplexityError('(unclosed')).toMatch(/parentheses/i);
    expect(fulltextQueryComplexityError('"unclosed')).toMatch(/quote/i);
  });
});

describe('SEC7-187: mediaUrl and subtitlesWindowUrl scheme allowlist', () => {
  test('allows http, https, and single-leading-slash paths; rejects javascript, data, //host', () => {
    expect(mediaUrl('https://cdn.example.org/a.mp4')).toBe('https://cdn.example.org/a.mp4');
    expect(mediaUrl('http://cdn.example.org/a.mp4')).toBe('http://cdn.example.org/a.mp4');
    expect(mediaUrl('/dedalo/media/av/404/a.mp4')).toBe('/dedalo/media/av/404/a.mp4');
    expect(mediaUrl('//evil.example/a.mp4')).toBe('');
    expect(mediaUrl('/\\evil.example/a.mp4')).toBe('');
    expect(mediaUrl('javascript:alert(1)')).toBe('');
    expect(mediaUrl('data:text/html,<script>alert(1)</script>')).toBe('');
    expect(subtitlesWindowUrl('javascript:alert(1)', 1, 2)).toBe('');
    expect(subtitlesWindowUrl('//evil.example/s.vtt', 1, 2)).toBe('');
    expect(subtitlesWindowUrl('/subs/a.vtt', 1, 2)).toBe('/subs/a.vtt?tc_in=1&tc_out=2');
  });
});
