/**
 * TODO-069 gate: the two rich-text image reconciles
 * (src/core/media/rich_text_image_reconcile.ts).
 *
 *  - PURE: every `src` form measured on real installs on 2026-10-26 (relative
 *    `../../../media/`, `?<cachebust>`, `/dedalo/<mediaDir>/`, a v6 custom
 *    root, spaces/`%20`), the non-images (another host, the v4 `btn.php` tag
 *    buttons), and "keyed to THIS record" vs a bare grammar match.
 *  - NATIVE (suite DB + suite media root): scratch test3 records planted raw
 *    and deleted by id; `rich_text_images` dry → apply → re-run 0, the
 *    original kept, the html otherwise unchanged, a TM row per saved lang, a
 *    missing file reported and untouched; `web_image_exposure` flags a
 *    published name its record does not embed, holds a fresh one, and its
 *    apply renames it out of the grammar and repoints the text that uses it.
 */

import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	symlinkSync,
	utimesSync,
	writeFileSync,
} from 'node:fs';
import * as fsPromises from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { config } from '../../src/config/config.ts';
import { readMatrixRecord } from '../../src/core/db/matrix.ts';
import { sql } from '../../src/core/db/postgres.ts';
import {
	claimKeyedWebImage,
	confinedWebFolderFile,
	webImageRelDir,
} from '../../src/core/media/ingest/upload.ts';
import {
	isKeyedTo,
	keyOfWebImage,
	parseLegacyWebImageSrc,
	rewriteImgSrcs,
	runRichTextImages,
	runWebImageExposure,
	storedWebImageSrc,
} from '../../src/core/media/rich_text_image_reconcile.ts';
import { assertTestDatabase } from '../../src/core/test_data/test_database_marker.ts';
import { DB_READY } from '../helpers/db_ready.ts';
import { refusalOfSync } from '../helpers/refusal.ts';

const REL = 'image/web';

describe('parseLegacyWebImageSrc — every measured historic form', () => {
	const cases: [string, string | null][] = [
		['../../../media/image/web/pedro.jpg?1557488096859', 'pedro.jpg'],
		['/dedalo/media/image/web/celia.jpeg', 'celia.jpeg'],
		['/v6/media/media_development/image/web/albufera.jpg', 'albufera.jpg'],
		[
			'/dedalo/media/image/web/Captura%20de%20pantalla%20copia_ES.jpg',
			'Captura de pantalla copia_ES.jpg',
		],
		[
			'/dedalo/media/image/web/Captura de pantalla copia_EN.jpg',
			'Captura de pantalla copia_EN.jpg',
		],
		['https://cdn.example.org/dedalo/media/image/web/x.jpg', null],
		['//cdn.example.org/media/image/web/x.jpg', null],
		['../../../inc/btn.php/[geo-n-1-]', null],
		['http://localhost:8080/dedalo/core/themes/default/default.svg', null],
		['/dedalo/media/image/web/sub/x.jpg', null],
		['/dedalo/media/image/thumb/x.jpg', null],
		// RCY-066: judged AFTER decoding — an encoded separator or dot-segment is never a name
		['/dedalo/media/image/web/..%2F..%2F..%2Fprivate%2F.env', null],
		['/dedalo/media/image/web/..%2Fzzrt_secret.jpg', null],
		['/dedalo/media/image/web/%2E%2E', null],
		['/dedalo/media/image/web/..', null],
		['/dedalo/media/image/web/a%5C..%5Cb.jpg', null],
		['/dedalo/media/image/web/x%00.jpg', null],
		['/dedalo/media/image/web/x%0A.jpg', null],
	];
	for (const [src, expected] of cases) {
		test(src, () => expect(parseLegacyWebImageSrc(src, REL, '')).toBe(expected));
	}
	test('an absolute webBase (split-origin media) is this install, not another host', () => {
		expect(
			parseLegacyWebImageSrc(
				'https://media.example.org/dedalo/media/image/web/x.jpg',
				REL,
				'https://media.example.org/dedalo/media',
			),
		).toBe('x.jpg');
	});
});

describe('the copy source is confined at BOTH doors (RCY-066)', () => {
	const dir = mkdtempSync(join(tmpdir(), 'dd_webfolder_'));
	const outside = join(dir, '..', `${basename(dir)}_outside.jpg`);
	writeFileSync(join(dir, 'ok.jpg'), 'ok');
	writeFileSync(outside, 'SECRET');
	symlinkSync(outside, join(dir, 'link.jpg'));
	mkdirSync(join(dir, 'sub.jpg'));
	afterAll(() => {
		rmSync(dir, { recursive: true, force: true });
		rmSync(outside, { force: true });
	});

	test('confinedWebFolderFile: a regular direct child only', () => {
		expect(confinedWebFolderFile(dir, 'ok.jpg')).toBe(join(dir, 'ok.jpg'));
		for (const name of [
			`../${basename(outside)}`,
			'..',
			'.',
			'',
			'a/b.jpg',
			'a\\b.jpg',
			'x\u0000.jpg',
			'link.jpg',
			'sub.jpg',
			'absent.jpg',
		]) {
			expect(refusalOfSync(() => confinedWebFolderFile(dir, name)).code, name).toBe(
				'media.invalid_path',
			);
		}
	});

	test('claimKeyedWebImage refuses a LINKED source before copying anything', () => {
		const record = { sectionTipo: 'test3', sectionId: 990079 };
		expect(
			refusalOfSync(() => claimKeyedWebImage(join(dir, 'link.jpg'), 'link.jpg', record)).code,
		).toBe('media.invalid_path');
	});
});

describe('isKeyedTo — the record captures, never a bare grammar match', () => {
	test('a keyed name is keyed to its own record only', () => {
		expect(isKeyedTo('pic_test3_5.jpg', 'test3', 5)).toBe(true);
		expect(isKeyedTo('pic-1_test3_5.jpg', 'test3', 5)).toBe(true);
		expect(isKeyedTo('pic_test3_5.jpg', 'test3', 6)).toBe(false);
	});
	test('a legacy name that merely parses is not keyed (photo_2019_3.jpg)', () => {
		expect(isKeyedTo('photo_2019_3.jpg', 'test3', 3)).toBe(false);
		expect(isKeyedTo('pic.jpg', 'test3', 3)).toBe(false);
	});
});

describe('the .legacy rename leaves the grammar, a lang suffix included', () => {
	test('`-legacy` after a _lg- suffix would still parse; `.legacy` never does', () => {
		expect(keyOfWebImage('x_rsc170_45_lg-spa-legacy.jpg')).not.toBeNull();
		expect(keyOfWebImage('x_rsc170_45_lg-spa.legacy.jpg')).toBeNull();
		expect(keyOfWebImage('x_rsc170_45.legacy.jpg')).toBeNull();
		expect(keyOfWebImage('x_rsc170_45.legacy2.jpg')).toBeNull();
	});
	test('an entity-encoded src resolves to the same file', () => {
		expect(parseLegacyWebImageSrc('/dedalo/media/image/web/a&amp;b.jpg', REL, '')).toBe('a&b.jpg');
	});
});

describe('rewriteImgSrcs — only the matched src changes', () => {
	test('a data-src attribute is not the src', () => {
		const html =
			'<img data-src="/dedalo/media/image/web/a.jpg" src="/dedalo/media/image/web/b.jpg">';
		expect(rewriteImgSrcs(html, (src) => `${src}!`)).toBe(
			'<img data-src="/dedalo/media/image/web/a.jpg" src="/dedalo/media/image/web/b.jpg!">',
		);
	});
	test('the rest of the html is byte-identical', () => {
		const html =
			'<p class="x">a <img alt="A" src="/old/a.jpg" width="10"> b <img src="/keep.jpg"></p>';
		expect(rewriteImgSrcs(html, (src) => (src === '/old/a.jpg' ? '/new/a.jpg' : null))).toBe(
			'<p class="x">a <img alt="A" src="/new/a.jpg" width="10"> b <img src="/keep.jpg"></p>',
		);
	});
});

const TABLE = 'matrix_test';
const SECTION = 'test3';
/** test3's component_text_area (translatable). */
const TEXT = 'test17';
/** test3's NON-translatable component_text_area: every save of it is lg-nolan. */
const TEXT_NOLAN = 'test98';
/** Scratch ids this file plants raw and deletes by id. */
const LEGACY_ID = 990071;
const EXPOSED_ID = 990072;
const EMBEDDER_ID = 990073;
const HELD_ID = 990074;
const ENCODED_EMBEDDER_ID = 990075;
const LANGLESS_EMBEDDER_ID = 990076;
const OTHER_COMPONENT_ID = 990077;
const TRAVERSAL_ID = 990078;
const RACE_ID = 990079;
const REFUSED_ID = 990080;
const AFTER_ID = 990081;
const LINKER_ID = 990082;
/** A component_text_area of another section: test3 does not store it. */
const TEXT_ELSEWHERE = 'testaa1008';
/** test3's component_input_text: not a text the reconcile rewrites. */
const INPUT_TEXT = 'test52';
const IDS = [
	LEGACY_ID,
	EXPOSED_ID,
	EMBEDDER_ID,
	HELD_ID,
	ENCODED_EMBEDDER_ID,
	LANGLESS_EMBEDDER_ID,
	OTHER_COMPONENT_ID,
	TRAVERSAL_ID,
	RACE_ID,
	REFUSED_ID,
	AFTER_ID,
	LINKER_ID,
];

describe.if(DB_READY)('the reconciles on the suite database', () => {
	const webDir = (): string => join(config.media.rootPath as string, webImageRelDir());
	const pubDir = (): string => join(config.media.rootPath as string, '.publication', 'pub');
	const prefix = `/dedalo/${config.mediaDir}/${REL}`;
	const files: string[] = [];
	const plantFile = (name: string, ageMs = 3 * 24 * 3_600_000): string => {
		mkdirSync(webDir(), { recursive: true });
		const path = join(webDir(), name);
		writeFileSync(path, name);
		const at = new Date(Date.now() - ageMs);
		utimesSync(path, at, at);
		files.push(path);
		return path;
	};
	async function plantText(sectionId: number, values: Record<string, string>): Promise<void> {
		const items = Object.entries(values).map(([lang, value], index) => ({
			id: index + 1,
			lang,
			value,
		}));
		await plantRaw(sectionId, { [TEXT]: items });
	}
	async function plantRaw(sectionId: number, string: Record<string, unknown[]>): Promise<void> {
		await sql.unsafe(
			`INSERT INTO "${TABLE}" (section_id, section_tipo, string) VALUES ($1, $2, $3::text::jsonb)`,
			[sectionId, SECTION, JSON.stringify(string)],
		);
	}
	const rawString = async (sectionId: number): Promise<string> =>
		(await readMatrixRecord(TABLE, SECTION, sectionId))?.rawText.string ?? '';
	const ours = (list: unknown) => (list as string[]).filter((name) => name.startsWith('zzrt_'));
	const only = (name: string) => name.startsWith('zzrt_');
	async function textOf(sectionId: number, lang: string): Promise<string> {
		const record = await readMatrixRecord(TABLE, SECTION, sectionId);
		const items =
			(record?.columns.string as Record<string, { lang: string; value: string }[]>)?.[TEXT] ?? [];
		return items.find((item) => item.lang === lang)?.value ?? '';
	}
	const sweep = async (): Promise<void> => {
		for (const id of IDS) {
			await sql.unsafe(`DELETE FROM "${TABLE}" WHERE section_tipo = $1 AND section_id = $2`, [
				SECTION,
				id,
			]);
			await sql.unsafe(
				'DELETE FROM matrix_time_machine WHERE section_tipo = $1 AND section_id = $2',
				[SECTION, id],
			);
			rmSync(join(pubDir(), `${SECTION}_${id}`), { force: true });
		}
		for (const path of files.splice(0)) rmSync(path, { force: true });
		// Whatever the runs minted from the planted names (keyed copies, .legacy renames).
		if (existsSync(webDir())) {
			for (const name of (await import('node:fs')).readdirSync(webDir())) {
				if (name.startsWith('zzrt_')) rmSync(join(webDir(), name), { force: true });
			}
		}
	};
	beforeAll(async () => {
		await assertTestDatabase('rich_text_image_reconcile');
		await sweep();
	});
	afterAll(sweep);

	test('rich_text_images: dry reports, apply copies + rewrites through the save (TM), re-run is 0', async () => {
		plantFile('zzrt_old photo.jpg');
		const html = (src: string) => `<p>See <img alt="x" src="${src}"> here.</p>`;
		await plantText(LEGACY_ID, {
			'lg-eng': html('../../../media/image/web/zzrt_old%20photo.jpg?1557488096859'),
			'lg-spa': `${html('/dedalo/media/image/web/zzrt_old photo.jpg')}<img src="${prefix}/zzrt_gone.jpg">`,
		});
		const scope = [SECTION];
		const before = await runRichTextImages({ apply: false, scope });
		const mine = (list: unknown) =>
			(list as string[]).filter((line) => line.startsWith(`${SECTION}/${LEGACY_ID} `));
		expect(mine(before.detail.changes)).toHaveLength(2);
		expect(mine(before.detail.missing)).toEqual([
			`${SECTION}/${LEGACY_ID} ${TEXT} lg-spa: zzrt_gone.jpg`,
		]);
		expect(before.applied).toBe(0);
		// a dry run wrote nothing
		expect(await textOf(LEGACY_ID, 'lg-eng')).toBe(
			html('../../../media/image/web/zzrt_old%20photo.jpg?1557488096859'),
		);

		const applied = await runRichTextImages({ apply: true, scope });
		expect(applied.applied).toBeGreaterThanOrEqual(2);
		const keyed = `zzrt_old_photo_${SECTION}_${LEGACY_ID}.jpg`;
		expect(existsSync(join(webDir(), keyed))).toBe(true);
		expect(existsSync(join(webDir(), 'zzrt_old photo.jpg'))).toBe(true); // the original is kept
		// one copy for the record, shared by both langs; the rest of the html unchanged
		expect(await textOf(LEGACY_ID, 'lg-eng')).toBe(html(storedWebImageSrc(keyed, REL)));
		expect(await textOf(LEGACY_ID, 'lg-spa')).toBe(
			`${html(storedWebImageSrc(keyed, REL))}<img src="${prefix}/zzrt_gone.jpg">`,
		);
		const tm = (await sql.unsafe(
			'SELECT count(*)::int AS n FROM matrix_time_machine WHERE section_tipo = $1 AND section_id = $2',
			[SECTION, LEGACY_ID],
		)) as { n: number }[];
		// one TM row per saved lang, each after its save-before row (the legacy html
		// is seeded RAW, no history — re-pinned 2026-11-12, T1-21)
		expect(tm[0]?.n).toBe(4);

		const again = await runRichTextImages({ apply: false, scope });
		expect(mine(again.detail.changes)).toEqual([]);
		expect(mine(again.detail.missing)).toHaveLength(1); // still reported, never rewritten
	});

	test('rich_text_images HOLDS a text a save would corrupt: another-lang slice of a non-translatable text, lang-less items', async () => {
		plantFile('zzrt_held.jpg');
		const img = `<img src="${prefix}/zzrt_held.jpg">`;
		await plantRaw(HELD_ID, {
			// non-translatable, stored under lg-eng: a save would ADD an lg-nolan copy
			[TEXT_NOLAN]: [{ id: 1, lang: 'lg-eng', value: `<p>${img}</p>` }],
			// an item with no lang: any save of this component would drop it
			[TEXT]: [
				{ id: 1, lang: 'lg-eng', value: `<p>${img}</p>` },
				{ id: 2, value: `<p>${img}</p>` },
			],
		});
		const before = await rawString(HELD_ID);
		const scope = [SECTION];
		const heldOf = (report: { detail: Record<string, unknown> }) =>
			(report.detail.held as string[]).filter((line) => line.startsWith(`${SECTION}/${HELD_ID} `));
		const dry = await runRichTextImages({ apply: false, scope });
		expect(heldOf(dry).sort()).toEqual([
			`${SECTION}/${HELD_ID} ${TEXT} (no lang): items without a lang (any save of this component drops them)`,
			`${SECTION}/${HELD_ID} ${TEXT} lg-eng: items without a lang (any save of this component drops them)`,
			`${SECTION}/${HELD_ID} ${TEXT_NOLAN} lg-eng: stored as lg-eng but saved as lg-nolan (a save would add a copy, not rewrite it)`,
		]);
		const applied = await runRichTextImages({ apply: true, scope });
		expect(heldOf(applied)).toHaveLength(3);
		expect(await rawString(HELD_ID)).toBe(before); // nothing saved
		expect(existsSync(join(webDir(), `zzrt_held_${SECTION}_${HELD_ID}.jpg`))).toBe(false); // nothing copied
	});

	/**
	 * Run `work` while another session's save of the record is open: it is seen by nobody
	 * until `work` waits for the row (pg says so), then it commits.
	 */
	async function withSaveInBetween<T>(
		sectionId: number,
		text: string,
		work: () => Promise<T>,
	): Promise<T> {
		const curator = await sql.reserve();
		try {
			await curator.unsafe('BEGIN');
			await curator.unsafe(
				`UPDATE "${TABLE}" SET string = $3::text::jsonb WHERE section_tipo = $1 AND section_id = $2`,
				[SECTION, sectionId, JSON.stringify({ [TEXT]: [{ id: 1, lang: 'lg-eng', value: text }] })],
			);
			const [self] = (await curator.unsafe('SELECT pg_backend_pid() AS pid')) as { pid: number }[];
			const running = work();
			let waiting = 0;
			for (let i = 0; i < 400 && waiting === 0; i++) {
				await Bun.sleep(25);
				const rows = (await curator.unsafe(
					'SELECT count(*)::int AS n FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))',
					[self?.pid],
				)) as { n: number }[];
				waiting = rows[0]?.n ?? 0;
			}
			await curator.unsafe('COMMIT');
			const result = await running;
			expect(waiting).toBeGreaterThan(0); // the run did reach the row while the save was open
			return result;
		} finally {
			curator.release();
		}
	}

	test('RDA-324 a text saved while rich_text_images runs is kept: its images are rewritten in the NEW text', async () => {
		plantFile('zzrt_race_a.jpg');
		plantFile('zzrt_race_b.jpg');
		const img = (name: string) => `<img src="${prefix}/${name}">`;
		await plantText(RACE_ID, {
			'lg-eng': `<p>old ${img('zzrt_race_a.jpg')}${img('zzrt_race_b.jpg')}</p>`,
		});
		const report = await withSaveInBetween(
			RACE_ID,
			`<p>the curator's text ${img('zzrt_race_a.jpg')}</p>`,
			() => runRichTextImages({ apply: true, scope: [SECTION] }),
		);
		const keyed = `zzrt_race_a_${SECTION}_${RACE_ID}.jpg`;
		expect(await textOf(RACE_ID, 'lg-eng')).toBe(
			`<p>the curator's text <img src="${storedWebImageSrc(keyed, REL)}"></p>`,
		);
		const mine = (list: unknown) =>
			(list as string[]).filter((line) => line.startsWith(`${SECTION}/${RACE_ID} `));
		expect(mine(report.detail.held)).toHaveLength(1);
		expect(mine(report.detail.failed)).toEqual([]);
		// The copy of the image the new text no longer has does not stay public.
		expect(existsSync(join(webDir(), keyed))).toBe(true);
		expect(existsSync(join(webDir(), `zzrt_race_b_${SECTION}_${RACE_ID}.jpg`))).toBe(false);
	}, 30_000);

	test('RDA-324 a text saved while web_image_exposure repoints it is kept', async () => {
		const exposed = `zzrt_rexp_${SECTION}_${EXPOSED_ID}.jpg`;
		plantFile(exposed);
		await sql.unsafe(`DELETE FROM "${TABLE}" WHERE section_tipo = $1 AND section_id = $2`, [
			SECTION,
			RACE_ID,
		]);
		await plantText(RACE_ID, { 'lg-eng': `<p>old <img src="${prefix}/${exposed}"></p>` });
		const run = await withSaveInBetween(
			RACE_ID,
			`<p>the curator's text <img src="${prefix}/${exposed}"></p>`,
			() =>
				runWebImageExposure({
					apply: true,
					isPublished: async (key) => key === `${SECTION}_${EXPOSED_ID}`,
					only: (name) => name === exposed,
				}),
		);
		expect(run.applied).toBe(1);
		const renamed = `zzrt_rexp_${SECTION}_${EXPOSED_ID}.legacy.jpg`;
		expect(await textOf(RACE_ID, 'lg-eng')).toBe(
			`<p>the curator's text <img src="${storedWebImageSrc(renamed, REL)}"></p>`,
		);
		for (const path of files.splice(0)) rmSync(path, { force: true });
	}, 30_000);

	test('RDA-1596 a text the save refuses is listed, its copy taken back, and the next record done', async () => {
		plantFile('zzrt_refused.jpg');
		const img = `<p><img src="${prefix}/zzrt_refused.jpg"></p>`;
		await plantRaw(REFUSED_ID, {
			// an item id no save accepts: the save THROWS
			[TEXT]: [{ id: 'x1', lang: 'lg-eng', value: img }],
			// a text of another section: held, and said by the dry run
			[TEXT_ELSEWHERE]: [{ id: 1, lang: 'lg-eng', value: img }],
		});
		await plantText(AFTER_ID, { 'lg-eng': img });
		const before = await rawString(REFUSED_ID);
		const lines = (list: unknown) =>
			(list as string[]).filter((line) => line.startsWith(`${SECTION}/${REFUSED_ID} `));
		const scope = [SECTION];
		const notDefined = `${SECTION}/${REFUSED_ID} ${TEXT_ELSEWHERE} lg-eng: the section does not define this field (a save of it is refused)`;
		const dry = await runRichTextImages({ apply: false, scope });
		expect(lines(dry.detail.held)).toEqual([notDefined]);

		const applied = await runRichTextImages({ apply: true, scope });
		expect(lines(applied.detail.held)).toEqual([notDefined]);
		expect(lines(applied.detail.failed)).toHaveLength(1);
		expect(lines(applied.detail.failed)[0]).toStartWith(
			`${SECTION}/${REFUSED_ID} ${TEXT} lg-eng: `,
		);
		expect(await rawString(REFUSED_ID)).toBe(before);
		expect(existsSync(join(webDir(), `zzrt_refused_${SECTION}_${REFUSED_ID}.jpg`))).toBe(false);
		expect(await textOf(AFTER_ID, 'lg-eng')).toContain(`zzrt_refused_${SECTION}_${AFTER_ID}.jpg`);
	});

	test('RDA-1596 / RDA-1620 web_image_exposure: a refused text and a link keep both names; the next file is done', async () => {
		const at = (stem: string, dot = '') => `zzrt_${stem}_${SECTION}_${EXPOSED_ID}${dot}.jpg`;
		const refused = at('b1');
		const forms: Record<string, (url: string) => string> = {
			c1: (url) => `<p><a href="${url}">plan</a></p>`,
			c2: (url) => `<p><img src='${url}'></p>`,
			c3: (url) => `<p>see ${url}. It is 100% done</p>`,
			c4: (url) => `<p><a href=${url}?123>plan</a></p>`,
		};
		// Used by nobody: another host's file of the same name, a longer name.
		const free = at('d1');
		for (const name of [refused, free, ...Object.keys(forms).map((stem) => at(stem))]) {
			plantFile(name);
		}
		for (const id of [REFUSED_ID, LINKER_ID]) {
			await sql.unsafe(`DELETE FROM "${TABLE}" WHERE section_tipo = $1 AND section_id = $2`, [
				SECTION,
				id,
			]);
		}
		await plantRaw(REFUSED_ID, {
			[TEXT]: [{ id: 'x1', lang: 'lg-eng', value: `<p><img src="${prefix}/${refused}"></p>` }],
		});
		const linking = Object.entries(forms).map(([stem, write]) => write(`${prefix}/${at(stem)}`));
		linking.push(`<p><a href="https://cdn.example.org${prefix}/${free}">x</a></p>`);
		await plantText(LINKER_ID, { 'lg-eng': linking.join('') });

		const applied = await runWebImageExposure({
			apply: true,
			isPublished: async (key) => key === `${SECTION}_${EXPOSED_ID}`,
			only: (name) => /^zzrt_[bcd]\d_/.test(name),
		});
		const failed = applied.detail.failed as string[];
		const kept = [refused, ...Object.keys(forms).map((stem) => at(stem))];
		expect(failed.map((line) => line.split(':')[0])).toEqual(kept);
		for (const name of kept) expect(existsSync(join(webDir(), name)), name).toBe(true);
		expect(applied.applied).toBe(1);
		expect(existsSync(join(webDir(), free))).toBe(false);
		expect(existsSync(join(webDir(), at('d1', '.legacy')))).toBe(true);
		for (const path of files.splice(0)) rmSync(path, { force: true });
	});

	test('RCY-066: an encoded traversal src or a planted link copies NOTHING into the public folder', async () => {
		// A file OUTSIDE the web folder (a master, ../private/.env …) and a link in the web
		// folder pointing at it. The editor plants both srcs in an ordinary text save.
		const secret = join(webDir(), '..', 'zzrt_secret.jpg');
		mkdirSync(webDir(), { recursive: true });
		writeFileSync(secret, 'SECRET BYTES');
		files.push(secret);
		const link = join(webDir(), 'zzrt_link.jpg');
		rmSync(link, { force: true });
		symlinkSync(secret, link);
		files.push(link);
		const value = `<p><img src="${prefix}/..%2Fzzrt_secret.jpg"><img src="${prefix}/zzrt_link.jpg"></p>`;
		await plantText(TRAVERSAL_ID, { 'lg-eng': value });
		const before = await rawString(TRAVERSAL_ID);
		const report = await runRichTextImages({ apply: true, scope: [SECTION] });
		const minted = readdirSync(webDir()).filter((name) => name.includes(`_${TRAVERSAL_ID}.`));
		expect(minted).toEqual([]);
		for (const name of readdirSync(webDir())) {
			if (!name.startsWith('zzrt_') || name === 'zzrt_link.jpg') continue;
			expect(readFileSync(join(webDir(), name), 'utf8'), name).not.toBe('SECRET BYTES');
		}
		expect(await rawString(TRAVERSAL_ID)).toBe(before);
		const lines = JSON.stringify(report.detail);
		expect(lines).toContain(`${SECTION}/${TRAVERSAL_ID}`);
	});

	test('web_image_exposure: a folder it cannot list is drift, never "0 exposed" (RDA-733)', async () => {
		const options = { apply: false, isPublished: async () => false, only: () => false };
		expect((await runWebImageExposure(options)).drift).toBe(0); // CONTROL
		const denied = Object.assign(new Error('EACCES'), { code: 'EACCES' });
		const spy = spyOn(fsPromises, 'readdir').mockRejectedValue(denied);
		try {
			const report = await runWebImageExposure(options);
			expect(report.drift).toBe(1);
			expect(report.detail.unreadable).toHaveLength(1);
			// CONTROL: no folder yet is an empty one.
			spy.mockRejectedValue(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }));
			expect((await runWebImageExposure(options)).drift).toBe(0);
		} finally {
			spy.mockRestore();
		}
	});

	test('web_image_exposure: a published name its record does not embed is drift; apply renames it and repoints its embedder', async () => {
		mkdirSync(pubDir(), { recursive: true });
		writeFileSync(join(pubDir(), `${SECTION}_${EXPOSED_ID}`), '');
		const exposed = `zzrt_dl_${SECTION}_${EXPOSED_ID}.jpg`;
		const ownKeyed = `zzrt_own_${SECTION}_${EXPOSED_ID}.jpg`;
		const fresh = `zzrt_fresh_${SECTION}_${EXPOSED_ID}.jpg`;
		plantFile(exposed);
		plantFile(ownKeyed);
		plantFile(fresh, 60_000); // inside the grace window: its text may not be saved yet
		// The keyed record embeds only its own image; ANOTHER record embeds the exposed one.
		await plantText(EXPOSED_ID, {
			'lg-eng': `<p><img src="${storedWebImageSrc(ownKeyed, REL)}"></p>`,
		});
		await plantText(EMBEDDER_ID, { 'lg-eng': `<p><img src="${prefix}/${exposed}"></p>` });
		const isPublished = async (key: string) => existsSync(join(pubDir(), key));

		const dry = await runWebImageExposure({ apply: false, isPublished, only });
		expect(ours(dry.detail.exposed)).toEqual([exposed]);
		expect(ours(dry.detail.recent)).toEqual([fresh]);

		const applied = await runWebImageExposure({ apply: true, isPublished, only });
		expect(applied.applied).toBe(1);
		const renamed = `zzrt_dl_${SECTION}_${EXPOSED_ID}.legacy.jpg`;
		expect(existsSync(join(webDir(), exposed))).toBe(false);
		expect(existsSync(join(webDir(), renamed))).toBe(true);
		expect(isKeyedTo(renamed, SECTION, EXPOSED_ID)).toBe(false); // out of the grammar
		expect(await textOf(EMBEDDER_ID, 'lg-eng')).toBe(
			`<p><img src="${storedWebImageSrc(renamed, REL)}"></p>`,
		);

		const again = await runWebImageExposure({ apply: false, isPublished, only });
		expect(ours(again.detail.exposed)).toEqual([]);
		for (const path of files.splice(0)) rmSync(path, { force: true });
	});

	test('web_image_exposure: an _lg- name leaves the grammar, an encoded reference is repointed, a reference it cannot rewrite keeps BOTH names', async () => {
		const isPublished = async (key: string) => existsSync(join(pubDir(), key));
		mkdirSync(pubDir(), { recursive: true });
		writeFileSync(join(pubDir(), `${SECTION}_${EXPOSED_ID}`), '');
		const subtitle = `zzrt_lg_${SECTION}_${EXPOSED_ID}_lg-spa.jpg`;
		const spaced = `zzrt_enc x_${SECTION}_${EXPOSED_ID}.jpg`;
		const langless = `zzrt_nolang_${SECTION}_${EXPOSED_ID}.jpg`;
		const elsewhere = `zzrt_other_${SECTION}_${EXPOSED_ID}.jpg`;
		for (const name of [subtitle, spaced, langless, elsewhere]) plantFile(name);
		// referenced only from a component that is not a text_area: only the final re-scan sees it
		await plantRaw(OTHER_COMPONENT_ID, {
			[INPUT_TEXT]: [{ id: 1, lang: 'lg-nolan', value: `<img src="${prefix}/${elsewhere}">` }],
		});
		await plantText(ENCODED_EMBEDDER_ID, {
			'lg-eng': `<p><img src="${prefix}/${encodeURI(spaced)}"></p>`,
		});
		await plantRaw(LANGLESS_EMBEDDER_ID, {
			[TEXT]: [{ id: 1, value: `<p><img src="${prefix}/${langless}"></p>` }],
		});

		const applied = await runWebImageExposure({ apply: true, isPublished, only });
		expect(ours(applied.detail.exposed).sort()).toEqual(
			[elsewhere, langless, spaced, subtitle].sort(),
		);
		expect(applied.applied).toBe(2);
		// the _lg- name: renamed to a name that no longer parses
		const subtitleLegacy = `zzrt_lg_${SECTION}_${EXPOSED_ID}_lg-spa.legacy.jpg`;
		expect(existsSync(join(webDir(), subtitle))).toBe(false);
		expect(keyOfWebImage(subtitleLegacy)).toBeNull();
		expect(existsSync(join(webDir(), subtitleLegacy))).toBe(true);
		// the %20 reference was found and repointed before the old name went
		const spacedLegacy = `zzrt_enc x_${SECTION}_${EXPOSED_ID}.legacy.jpg`;
		expect(existsSync(join(webDir(), spaced))).toBe(false);
		expect(await textOf(ENCODED_EMBEDDER_ID, 'lg-eng')).toBe(
			`<p><img src="${storedWebImageSrc(spacedLegacy, REL)}"></p>`,
		);
		// a lang-less item cannot be saved: both names stay, the text still resolves, reported
		expect(existsSync(join(webDir(), langless))).toBe(true);
		expect(existsSync(join(webDir(), `zzrt_nolang_${SECTION}_${EXPOSED_ID}.legacy.jpg`))).toBe(
			true,
		);
		expect(await rawString(LANGLESS_EMBEDDER_ID)).toContain(`${prefix}/${langless}`);
		expect(
			(applied.detail.failed as string[]).filter((line) => line.startsWith(langless)),
		).toHaveLength(1);
		// the re-scan before the unlink: a reference outside any rewritable text keeps both names
		expect(existsSync(join(webDir(), elsewhere))).toBe(true);
		expect(
			(applied.detail.failed as string[]).filter((line) => line.startsWith(elsewhere)),
		).toHaveLength(1);
		// a re-run reuses the links it left, and still refuses
		const again = await runWebImageExposure({ apply: true, isPublished, only });
		expect(ours(again.detail.exposed).sort()).toEqual([elsewhere, langless].sort());
		expect(again.applied).toBe(0);
		expect(existsSync(join(webDir(), `zzrt_nolang_${SECTION}_${EXPOSED_ID}.legacy2.jpg`))).toBe(
			false,
		);
	});
});
