/**
 * Permanent regression gate for SEC7 Wave 5 (Auth, Edge, Logging, XSS & Media Quarantine):
 *   - SEC7-006 / SEC7-032: nginx MEDIA-03 maps use `~*` across protection.ts, host_map.ts,
 *     and deploy templates; Bun fallback quarantines .xml/.xsl/.xslt as well as .svg;
 *     dispatch.ts reflects csrf_token only on ok:true or auth.csrf_failed.
 *   - SEC7-018: confirmPasswordReset throttles before assertConfirmable and validates
 *     password policy before looking up resetId.
 *   - SEC7-019: log sink sanitizes text-mode error strings (escapes CRLF/ANSI/controls).
 *   - SEC7-021: get_coins_by_period scopes thesaurus sections and coin locators by principal.
 *   - SEC7-040: truncateHtml tagTextPairs and word-boundary cut are quote-aware.
 *   - RDA-045: a served preview of any stored text ends in the data state (SEC7-040, completed).
 *   - SEC7-041: tool_transcription assign_speakers sanitizes badge markup via detached <template>.
 *   - SEC7-060: vendor/json-view escapes HTML in rendered keys/values/types.
 */
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { config } from '../../src/config/config.ts';
import { servedTextPreview } from '../../src/core/components/component_text_area/emit.ts';
import { createSvgTagPathMemo } from '../../src/core/components/component_text_area/tag_html.ts';
import { writeToConsole } from '../../src/core/log/sink.ts';
import { buildNginxMap, TEMPLATE_VERSION } from '../../src/core/media/protection.ts';
import { tagTextPairs, truncateHtml } from '../../src/core/resolve/truncate_html.ts';
import { closeAtDataState, sanitizeRichText } from '../../src/core/security/html_sanitize.ts';
import { getPermissions } from '../../src/core/security/permissions.ts';
import { filterLocatorsInScope } from '../../src/core/security/record_scope.ts';
import { mediaSvgSafetyHeaders } from '../../src/server.ts';
import { DB_READY } from '../helpers/db_ready.ts';

const ROOT = join(import.meta.dir, '..', '..');
const read = (rel: string) => readFileSync(join(ROOT, rel), 'utf8');

describe('SEC7 Wave 5 — Auth, Edge, Logging, XSS & Media Quarantine', () => {
	test('SEC7-006/032: MEDIA-03 maps are case-insensitive (~*), TEMPLATE_VERSION >= 9, Bun fallback covers xml/xsl/xslt', () => {
		expect(TEMPLATE_VERSION).toBeGreaterThanOrEqual(9);
		const map = buildNginxMap();
		const regexLines = map.split('\n').filter((l) => l.includes('image/') || l.includes('(?:svg|'));
		expect(regexLines.length).toBeGreaterThanOrEqual(4);
		for (const line of regexLines) {
			expect(line).toContain('"~*');
		}
		for (const rel of [
			'deploy/nginx.simple.conf',
			'deploy/nginx.simple-tls.conf.tpl',
			'deploy/dedalo-media-rules.sh',
			'publication/host_agent/src/rules/host_map.ts',
		]) {
			const body = read(rel);
			expect(body).not.toMatch(/"~\\?\./);
			expect(body).toContain('"~*');
		}
		const xmlHeaders = mediaSvgSafetyHeaders(['doc', '0', 'evil.XML'], 'application/xml');
		expect(xmlHeaders['Content-Disposition']).toBe('attachment');
		expect(xmlHeaders['Content-Security-Policy']).toContain('sandbox');
		const upperSvg = mediaSvgSafetyHeaders(['doc', '0', 'evil.SVG'], 'application/octet-stream');
		expect(upperSvg['Content-Disposition']).toBe('attachment');
		expect(upperSvg['Content-Security-Policy']).toContain('sandbox');
	});

	test('SEC7-006: dispatch.ts reflects csrf_token only on ok:true or auth.csrf_failed', () => {
		const dispatch = read('src/core/api/dispatch.ts');
		expect(dispatch).toContain("result.body.ok === true || errCode === 'auth.csrf_failed'");
	});

	test('SEC7-018: password_reset throttles before assertConfirmable and checks policy before loadPasswordReset', () => {
		const src = read('src/core/security/password_reset.ts');
		const policyIdx = src.indexOf('const brokenRule = passwordPolicyFailure(newPassword);');
		const loadIdx = src.indexOf('const pending = loadPasswordReset(resetId);');
		expect(policyIdx).toBeGreaterThan(0);
		expect(loadIdx).toBeGreaterThan(policyIdx);
		const throttleIdx = src.indexOf("buildThrottleKey('pwreset_verify', resetId, clientIp)");
		const assertIdx = src.indexOf('assertConfirmable(resetId, newPassword);');
		expect(throttleIdx).toBeGreaterThan(0);
		expect(assertIdx).toBeGreaterThan(throttleIdx);
	});

	test('SEC7-019: writeToConsole escapes CRLF and ANSI sequences in text-mode errors', () => {
		const captured: unknown[][] = [];
		const orig = console.error;
		console.error = (...args: unknown[]) => {
			captured.push(args);
		};
		try {
			writeToConsole({
				kind: 'event',
				severity: 'error',
				line: '[test] boom',
				error: new Error('bad\r\nFAKE_LINE\x1b[31mred'),
			});
		} finally {
			console.error = orig;
		}
		expect(captured).toHaveLength(1);
		const errArg = String(captured[0]?.[1] ?? '');
		expect(errArg).not.toContain('\nFAKE_LINE');
		expect(errArg).not.toContain('\x1b[');
		expect(errArg).toContain('\\r\\nFAKE_LINE');
		expect(errArg).toContain('\\x1b[31m');
	});

	test.if(DB_READY)(
		'SEC7-021: principal grants deny unauthorized sections and filterLocatorsInScope drops out-of-scope locators',
		async () => {
			const noGrant = {
				userId: 999_999_942,
				isGlobalAdmin: false,
				isDeveloper: false,
			};
			expect(await getPermissions(noGrant, 'test3', 'test3')).toBe(0);

			const locators = [{ section_tipo: 'test3', section_id: 1 }];
			const unscoped = await filterLocatorsInScope(locators, undefined, config.usersSectionTipo);
			const kept = await filterLocatorsInScope(locators, noGrant, config.usersSectionTipo);
			expect(unscoped.length).toBe(1);
			expect(kept.length).toBe(0);
		},
	);

	test('SEC7-040: truncateHtml tagTextPairs and word-boundary cut are quote-aware', () => {
		const pairs = tagTextPairs('<p title="x>y">hello</p>');
		expect(pairs[0]?.[0]).toBe('<p title="x>y">');
		const out = truncateHtml(20, '<p title="a>b c">hello world and more text here</p>');
		expect(out.startsWith('<p title="a>b c">')).toBe(true);
		expect(out.endsWith('</p>')).toBe(true);
	});

	/** The cases of RDA-045: every one a value the save gate stores byte for byte. */
	const words = 'palabra '.repeat(40);
	const SECOND =
		'<p title="><style>*{color:red}</style><form action=https://evil.example><input name=pw></form>">second</p>';
	const ADVERSARIAL: Record<string, string> = {
		'raw < plus a quote': `<p>a < b ' <a title="' > ${words}">x</a></p>`,
		'raw < plus a double quote': `<p>a < b " <a title='" > ${words}'>x</a></p>`,
		'the 16 KiB cut inside an attribute': `${'<i></i>'.repeat(2338)}<a title="${'z'.repeat(400)}">x</a>`,
		'the 16 KiB cut inside a quoted >': `${'<i></i>'.repeat(2338)}<a title="${'z>'.repeat(200)}">x</a>`,
		'an apostrophe in an attribute name position': `<p l'anvers title="' > ${words}">x</p>`,
		'a raw < before the last word': `${words}< fin`,
		'a > in a quoted attribute': `<p title="a>b c">${words}</p>`,
	};

	test('RDA-045: a served preview of ANY stored text ends in the data state', async () => {
		const reader = { mayRead: async () => false } as never;
		const preview = (value: string, max: number) =>
			servedTextPreview(value, max, { memo: createSvgTagPathMemo(), reader });
		// random mixes of the same fragments, each first made what the save gate stores
		const PARTS = [
			'<',
			'< ',
			'<b>',
			'</b>',
			'<a title="',
			"<a title='",
			'">',
			"'>",
			'"',
			"'",
			'>',
			'=',
			' ',
			'&amp;',
			'<br>',
			'<!-- it',
			'-->',
			'palabra ',
			'<i',
			'/',
			'</',
		];
		let seed = 45;
		const next = (n: number) => {
			seed = (seed * 1103515245 + 12345) % 2147483648;
			return Math.floor((seed / 2147483648) * n);
		};
		const random = Array.from({ length: 400 }, () =>
			Array.from({ length: 30 }, () => PARTS[next(PARTS.length)]).join(''),
		);
		expect(sanitizeRichText(SECOND)).toBe(SECOND);
		for (const [name, value] of Object.entries(ADVERSARIAL)) {
			expect(sanitizeRichText(value), `${name}: stored as is`).toBe(value);
		}
		for (const value of [
			...Object.values(ADVERSARIAL),
			...random.map((r) => sanitizeRichText(r)),
		]) {
			for (const max of [20, 130, 220]) {
				const shown = await preview(value, max);
				expect(closeAtDataState(shown), value.slice(0, 300)).toBe(shown);
				expect(sanitizeRichText(shown), value.slice(0, 300)).toBe(shown);
				// the client's join: the second entry stays the one <p> it is
				const live: string[] = [];
				await new HTMLRewriter()
					.on('style,form,input', { element: (el) => void live.push(el.tagName) })
					.transform(new Response(`${shown} | ${await preview(SECOND, max)}`))
					.text();
				expect(live, value.slice(0, 300)).toEqual([]);
			}
		}
	});

	test('RDA-045: a raw < and an apostrophe are text, and the markup after them stays markup', () => {
		const value = `<p>peso < 3 g, l'anvers <strong>bold</strong> <a href="/x/yyyy">link</a> ${words}</p>`;
		const out = truncateHtml(60, value);
		expect(out).toStartWith(
			`<p>peso < 3 g, l'anvers <strong>bold</strong> <a href="/x/yyyy">link</a> palabra`,
		);
		expect(out).toEndWith('...</p>');
		// a comment ends at its own mark, whatever it holds
		expect(tagTextPairs("a<!-- it's > one --><b>c</b>").map(([tag]) => tag)).toEqual([
			undefined,
			"<!-- it's > one -->",
			'<b>',
			'</b>',
		]);
		expect(truncateHtml(130, 'a > b <i>c</i>')).toBe('a > b <i>c</i>');
	});

	test('SEC7-041: tool_transcription assign_speakers avoids raw insertAdjacentHTML', () => {
		const js = read('tools/tool_transcription/js/tool_transcription.js');
		expect(js).not.toContain(
			"badge.insertAdjacentHTML( 'afterbegin', self.transcription_component.tags_to_html(",
		);
		expect(js).toContain("document.createElement('template')");
	});

	test('SEC7-060: vendor/json-view escapes HTML in keys and values', () => {
		const js = read('vendor/json-view/jsonview.bundle.js');
		expect(js).toContain('function escapeHtml(raw)');
		expect(js).toContain('escapeHtml(params.key)');
		expect(js).toContain('escapeHtml(params.value)');
	});
});
