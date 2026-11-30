/**
 * API v1's data call on init's last screen (C6 campaign 2026-11-30, F5): `<v1>/json/tables_info`,
 * fetched WITHOUT the access code. Right = HTTP 200 + JSON (v1's own `"Error. Empty user code"`
 * answer proves the web server routes the call into json/index.php); a 404 there, while v1's
 * documentation page answers, is the missing routing rules of the include — named as such, with
 * the re-run that renders them.
 */
import { describe, expect, test } from 'bun:test';
import { judgeProbe, type ProbeContext, readProbe } from '../src/provision/init/public_probe';
import { derive } from '../src/provision/layout';
import type { PublicUrl } from '../src/provision/public_urls';
import { publicApiUrls } from '../src/provision/public_urls';
import { unixDeclaration } from './fixtures/provision_declaration';

const LAYOUT = derive({
	...unixDeclaration(),
	site: { domain: 'example.org', fpm: { flavor: 'debian' as const, version: '8.4' } },
});
const SITE = LAYOUT.site as NonNullable<typeof LAYOUT.site>;
const URLS = publicApiUrls('https://example.org', {
	v2: SITE.v2ApiPath,
	v1: SITE.v1?.apiPath ?? null,
});
const CALL = URLS.find((entry) => entry.id === 'v1.json') as PublicUrl;
const CTX: ProbeContext = {
	webUnit: 'apache2',
	v2Unit: LAYOUT.v2.unit,
	v1Unit: 'php8.4-fpm',
	sentTo: '127.0.0.1:443',
	rerun: 'sh /x/install.sh demo',
};
const answered = (status: number, type = '') =>
	readProbe({ code: 0, stdout: `${status}\t${type}\t`, stderr: '' });

describe("API v1's data call", () => {
	test('is listed for a v1 host, at the documented address, with no access code in it', () => {
		expect(CALL.url).toBe('https://example.org/dedalo/publication/server_api/v1/json/tables_info');
		expect(CALL.url).not.toContain('code');
		expect(
			publicApiUrls('https://example.org', { v2: SITE.v2ApiPath, v1: null }).some(
				(entry) => entry.id === 'v1.json',
			),
		).toBe(false);
	});

	test("right: HTTP 200 and JSON (v1's 'Empty user code' answer)", () => {
		expect(judgeProbe(CALL, answered(200, 'application/json'), CTX).ok).toBe(true);
		expect(judgeProbe(CALL, answered(200, 'text/html'), CTX).ok).toBe(false);
	});

	test('a 404 names the routing rules of the include and the re-run that renders them', () => {
		const verdict = judgeProbe(CALL, answered(404), CTX);
		expect(verdict.ok).toBe(false);
		expect(verdict.problem).toContain("does not route API v1's data calls");
		expect(verdict.fix).toContain('sh /x/install.sh demo');
		// The documentation page keeps its own reading.
		const docs = URLS.find((entry) => entry.id === 'v1.docs') as PublicUrl;
		expect(judgeProbe(docs, answered(404), CTX).problem).toBe(
			'the web server finds no API v1 at this address',
		);
	});
});
