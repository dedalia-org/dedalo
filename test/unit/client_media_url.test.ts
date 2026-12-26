/**
 * Media component client URLs are versioned by the FILE, not the render
 * (WC-2026-10-29-posterframe-url-version): `get_media_url` (component_media_common/js/media_url.js)
 * yields `?dv=<file_time.time>-<file_size>` — stable across renders (HTTP cache reused),
 * new when either changes (a re-transcode, a same-second rewrite of another size) —
 * — and a trimmed part (vbegin / vend) joins that query as its own parameters (RDA-1323);
 * and falls back to the render time when the scan has no file_time (never cached).
 */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { join } from 'node:path';

const globals = globalThis as unknown as Record<string, unknown>;
const saved = globals.DEDALO_MEDIA_URL;
let get_media_url: (
	file_info: Record<string, unknown>,
	fragment?: Record<string, unknown> | null,
) => string;

beforeAll(async () => {
	globals.DEDALO_MEDIA_URL = '/dedalo/media';
	({ get_media_url } = await import(
		join(
			import.meta.dir,
			'..',
			'..',
			'client',
			'dedalo',
			'core',
			'component_media_common',
			'js',
			'media_url.js',
		)
	));
});
afterAll(() => {
	globals.DEDALO_MEDIA_URL = saved;
});

const file = (time: number | null, size: number) => ({
	file_path: '/av/404/0/test94_test3_1.mp4',
	file_size: size,
	file_time: time === null ? null : { time },
});

test('versioned by file_time + file_size, stable across renders', () => {
	const url = get_media_url(file(65116987113, 722370));
	expect(url).toBe('/dedalo/media/av/404/0/test94_test3_1.mp4?dv=65116987113-722370');
	expect(get_media_url(file(65116987113, 722370))).toBe(url);
});

test('a new mtime OR a same-second rewrite of another size gives a new URL', () => {
	const url = get_media_url(file(65116987113, 722370));
	expect(get_media_url(file(65116987114, 722370))).not.toBe(url);
	expect(get_media_url(file(65116987113, 722371))).not.toBe(url);
});

test('no file_time → render-time token (never served stale)', () => {
	const before = Date.now();
	const v = Number(get_media_url(file(null, 1)).split('?dv=')[1]);
	expect(v).toBeGreaterThanOrEqual(before);
});

test('a fragment asks for its own part: version, vbegin and vend are three parameters', () => {
	const query = (fragment: Record<string, unknown>) =>
		Object.fromEntries(
			new URL(get_media_url(file(65116987113, 722370), fragment), 'http://localhost').searchParams,
		);
	const dv = '65116987113-722370';
	expect(query({ tc_in: 812, tc_out: '948' })).toEqual({ dv, vbegin: '812', vend: '948' });
	// from the start; to the end
	expect(query({ tc_in: 0, tc_out: 948 })).toEqual({ dv, vbegin: '0', vend: '948' });
	expect(query({ tc_in: 812, tc_out: null })).toEqual({ dv, vbegin: '812' });
	expect(get_media_url(file(65116987113, 722370), null)).toEndWith(`?dv=${dv}`);
});
