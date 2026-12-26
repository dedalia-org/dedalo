/**
 * Wave S3-12 (B09_pubapi_v2) regression tests: SEC7-175..187
 */
import { describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { handler } from '../src/app';
import { dbNames } from '../src/config';
import { MAX_FILTER_VALUE_LENGTH, MAX_OFFSET, MAX_TIPO_LENGTH } from '../src/constants';
import { __setTestDbExecute } from '../src/db/pool';
import type { DbRow } from '../src/db/types';
import { ValidationError } from '../src/errors';
import { DOCS_CONTENT_SECURITY_POLICY } from '../src/routes/docs';
import { resolveRelations } from '../src/services/resolve.service';
import { invalidateSchemaCache } from '../src/services/schema.service';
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

  test('nginx config and the timeout wiring match contract', () => {
    const nginx = read('nginx/dedalo_api.conf');
    expect((nginx.match(/X-Content-Type-Options "nosniff" always;/g) ?? []).length).toBeGreaterThanOrEqual(3);
    expect((nginx.match(/X-Frame-Options "DENY" always;/g) ?? []).length).toBeGreaterThanOrEqual(3);
    const timeout = read('src/middleware/timeout.ts');
    expect(timeout).toContain('if (isStreamingPath(req) || isBatchPath(req)) return withRequestDeadline(deadline, run);');
  });
});

/** The Apache the sample is checked with, where the machine has one (macOS, a Debian/EL host). */
const HTTPD = [
  { bin: '/usr/sbin/httpd', modules: '/usr/libexec/apache2' },
  { bin: '/usr/sbin/httpd', modules: '/usr/lib64/httpd/modules' },
  { bin: '/usr/sbin/apache2', modules: '/usr/lib/apache2/modules' },
].find((row) => existsSync(row.bin) && existsSync(row.modules));

/** The sample's directives with the block they stand in, comments dropped. */
function apacheDirectives(text: string): { block: string | null; line: string }[] {
  let block: string | null = null;
  const out: { block: string | null; line: string }[] = [];
  for (const line of text.split('\n').map((raw) => raw.trim())) {
    if (line === '' || line.startsWith('#')) continue;
    if (line.startsWith('</')) block = null;
    else if (line.startsWith('<')) block = line;
    else out.push({ block, line });
  }
  return out;
}

// G3-R6-publication#5-1: ProxyTimeout inside <Location> is a syntax error that stops the whole Apache.
describe('the Apache sample an operator enables', () => {
  const directives = apacheDirectives(read('apache/dedalo_api.conf'));

  test('no directive Apache refuses inside <Location>; the timeouts are on ProxyPass, /mcp first', () => {
    expect(directives.filter((row) => row.block !== null && /^Proxy(?!Pass(Reverse)?\s)/.test(row.line))).toEqual([]);
    expect(directives.filter((row) => row.line.startsWith('ProxyPass ')).map((row) => row.line)).toEqual([
      'ProxyPass http://127.0.0.1:3100/mcp timeout=3600',
      'ProxyPass http://127.0.0.1:3100/ timeout=30',
      'ProxyPass http://127.0.0.1:3100/health',
    ]);
  });

  test.skipIf(HTTPD === undefined)('a real Apache accepts it', () => {
    const { bin, modules } = HTTPD as NonNullable<typeof HTTPD>;
    const root = mkdtempSync(join(tmpdir(), 'dedalo_apache_sample_'));
    try {
      const wanted = { mpm_prefork: 'mod_mpm_prefork', unixd: 'mod_unixd', authz_core: 'mod_authz_core', headers: 'mod_headers', env: 'mod_env', proxy: 'mod_proxy', proxy_http: 'mod_proxy_http' };
      // A module compiled in (Debian: unixd) has no file and is already there.
      const loads = Object.entries(wanted).filter(([, file]) => existsSync(join(modules, `${file}.so`))).map(([name, file]) => `LoadModule ${name}_module ${join(modules, `${file}.so`)}`);
      // A copy: macOS keeps its own httpd out of the user's folders.
      writeFileSync(join(root, 'dedalo_api.conf'), read('apache/dedalo_api.conf'));
      writeFileSync(join(root, 'httpd.conf'), [`ServerRoot "${root}"`, `Mutex file:${root} default`, 'ServerName localhost', 'Listen 127.0.0.1:39170', `ErrorLog ${root}/error.log`, ...loads, `Include "${root}/dedalo_api.conf"`, ''].join('\n'));
      const run = Bun.spawnSync([bin, '-t', '-f', join(root, 'httpd.conf')], { stdout: 'pipe', stderr: 'pipe' });
      const said = `${run.stdout}${run.stderr}`;
      expect(said).toContain('Syntax OK');
      expect(said).not.toContain('AH01146'); // "ignoring parameter": a timeout that never takes effect
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('SEC7-180, RDA-477/418: what a resolve map may name', () => {
  /** Every table exists; `code` is the column under test, of `codeType`. */
  const seam = (codeType: string, reads: string[]) => async (_db: string, sql: string, params: unknown[]): Promise<DbRow[]> => {
    if (sql.includes('INFORMATION_SCHEMA.COLUMNS'))
      return [['section_id', 'int'], ['lang', 'varchar'], ['code', codeType]].map(([COLUMN_NAME, DATA_TYPE]) => ({ COLUMN_NAME, DATA_TYPE }));
    if (sql.includes('INFORMATION_SCHEMA')) return [];
    reads.push(sql);
    if (sql.includes(' AS matches,')) return [{ match_value: params[0], match_key: 'k', matches: 1, kept_section_id: 7 }];
    return [{ section_id: 7, lang: 'lg-eng', code: String(params[0]) }];
  };
  const resolve = async (map: Record<string, string>, codeType = 'varchar') => {
    const reads: string[] = [];
    const rows: Record<string, unknown>[] = [{ section_id: 1, x: ['c1'] }];
    invalidateSchemaCache();
    __setTestDbExecute(seam(codeType, reads));
    try {
      return { rows: await resolveRelations(dbNames[0], rows, JSON.stringify(map), []), reads };
    } finally {
      __setTestDbExecute(null);
      invalidateSchemaCache();
    }
  };

  test('every level a path passes through counts, and the refusal names the implied ones', async () => {
    const paths = ['a.b.c', 'd.e.f', 'g.h.i', 'j.k.l'];
    const mapOf = (keys: string[]) => Object.fromEntries(keys.map(key => [key, 't']));
    await expect(resolve(mapOf(paths.slice(0, 3)))).resolves.toBeDefined(); // 9 columns
    const refusal = await resolve(mapOf(paths)).catch((error: Error) => error as Error);
    expect(refusal).toBeInstanceOf(ValidationError);
    expect((refusal as Error).message).toContain('resolves 12 columns: the 4 named');
    expect((refusal as Error).message).toContain('(a, a.b, d, d.e, g, g.h, j, j.k)');
  });

  // Owner ruling 2026-12-06: a `table.column` target is answered, whatever type diffusion gave it.
  test.each(['varchar', 'text', 'mediumtext', 'json'])('a %s target column is answered', async (codeType) => {
    const { rows, reads } = await resolve({ x: 't.code' }, codeType);
    expect(rows[0].x).toEqual([{ section_id: 7, lang: 'lg-eng', code: 'c1' }]);
    // Bounded: the tally groups the bound ids, and the row read carries its LIMIT.
    expect(reads.filter(sql => sql.includes('GROUP BY `code`') || / LIMIT 32$/.test(sql))).toEqual(reads);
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
  test('deduplicates terms case-insensitively', () => {
    expect(splitTerms('War war WAR peace')).toEqual(['War', 'peace']);
    expect(previewTerms('Foo foo FOO bar').map(({ word }) => word)).toEqual(['Foo', 'bar']);
  });

  test('no published markup reaches the excerpt: tags removed, the rest escaped, <mark> the only tag', () => {
    const payload = '<img src=x onerror=alert(1)> guerra <script>alert(2)</script>';
    const [frag] = extractFragments(payload, 'guerra', 100, 1);
    expect(frag.text).toContain('<mark>guerra</mark>');
    expect(frag.text).not.toContain('<img');
    expect(frag.text).not.toContain('<script>');
    // G3-R7-publication#4-3 (WC-2026-12-22-publication-api-v2-excerpt-html): the tag is removed, not shown.
    expect(frag.text).toBe(' <mark>guerra</mark> alert(2)');
    // Markup the entities spell, or that removing a tag assembles, is text: escaped, never a tag.
    for (const hostile of ['&lt;img src=x onerror=alert(1)&gt; guerra', '&#60;script&#62; guerra', '<scr<b>ipt>alert(1)</scr</b>ipt> guerra', '<img src=x onerror="a>b" guerra'])
      expect([hostile, extractFragments(hostile, 'guerra', 200, 1)[0].text.replaceAll(/<\/?mark>/g, '')]).toEqual([hostile, expect.not.stringMatching(/[<>]/)]);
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
    // RDA-856: a combining mark is part of the word, however the word was typed.
    for (const word of ['हिन्दी', 'கண்டி', 'العربيةُ', 'ירושלַיִם', 'cafe\u0301', '𐌰𐌱']) {
      expect([word, fulltextQueryComplexityError(`${word}*`)]).toEqual([word, null]);
    }
    for (const single of ['é', 'e\u0301']) expect(fulltextQueryComplexityError(`${single}*`)).toMatch(/prefix/i);
    expect(fulltextQueryComplexityError('((((a))))')).toMatch(/depth/i);
    expect(fulltextQueryComplexityError('a b c d e f g h i j k l m n o p q r s t u')).toMatch(/term/i);
    // RDA-857: whatever separates them, 21 words are 21 words.
    const letters = [...'abcdefghijklmnopqrstu'].map(letter => `${letter}${letter}`);
    for (const separator of [',', '.', '/', '-', "'", ' ']) {
      expect([separator, fulltextQueryComplexityError(letters.join(separator))]).toEqual([separator, expect.stringMatching(/term/i)]);
      expect([separator, fulltextQueryComplexityError(letters.slice(1).join(separator))]).toEqual([separator, null]);
    }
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
