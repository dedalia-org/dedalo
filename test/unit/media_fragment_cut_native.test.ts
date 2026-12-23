/**
 * RCZ-123 (owner ruling 2026-12-17) — what `download_fragment` cuts, and how much
 * the `fragments/` cache may hold.
 *
 * Before: the span was the caller's `tc_in_secs` / `tc_out_secs` and the tag id only
 * a file name, so a level-1 reader looped tags t1..t64 with tc 0..1e9 and left 64
 * full-length served copies in every AV bucket; the cache was bounded by COUNT.
 *
 * B — THE SPAN IS THE RECORD'S: the tag id is resolved against the index of the AV's
 * transcription (the record's component_text_area related to the component_av) and
 * the seconds are that tag's; a tag the record does not hold is refused.
 * A — THE CACHE IS A BYTE BUDGET (DEDALO_AV_FRAGMENT_CACHE_BYTES, 2 GiB default):
 * oldest evicted past it; the cut just made always stays.
 *
 * The situation is BUILT (zz scratch TLD, torn down after): a section, its
 * component_av, a component_text_area whose ontology `relations` name that AV, and
 * one record whose transcription holds four index tags with time codes. The cuts
 * that need real bytes synthesize a 3 s clip (`ffmpeg -f lavfi testsrc`) into a
 * marked scratch media root and are `test.if(ffmpeg present)`, reason in the name.
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import {
	closeSync,
	existsSync,
	ftruncateSync,
	mkdirSync,
	openSync,
	readdirSync,
	renameSync,
	rmSync,
	utimesSync,
	writeFileSync,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { config } from '../../src/config/config.ts';
import type { ApiRequestContext } from '../../src/core/api/handler_context.ts';
import { componentAvApiActions } from '../../src/core/api/handlers/dd_component_av_api.ts';
import { mediaTypeOf } from '../../src/core/concepts/media.ts';
import { isTempSiblingName, tempSibling } from '../../src/core/media/atomic.ts';
import * as ffmpeg from '../../src/core/media/engine/ffmpeg.ts';
import { runBinary } from '../../src/core/media/engine/spawn.ts';
import { buildMediaLocation, stemRecord } from '../../src/core/media/path.ts';
import * as fragmentModule from '../../src/core/media/tools/fragment.ts';
import {
	buildAvFragment,
	FRAGMENT_FOLDER_MAX,
	FRAGMENT_TEMP_DEBRIS_AGE_MS,
	fragmentFileName,
	fragmentLocation,
	pruneFragmentFolder,
	watermarkFilePath,
} from '../../src/core/media/tools/fragment.ts';
import { resolveIndexTagSpan } from '../../src/core/media/tools/fragment_tag.ts';
import * as permissions from '../../src/core/security/permissions.ts';
import {
	dropSituation,
	ensureSituation,
	situation,
} from '../../src/core/test_data/situations/situation.ts';
import { mustGet } from '../helpers/assert.ts';
import { resetMediaRoot } from '../helpers/media_scratch_root.ts';
import { scratchDir } from '../helpers/scratch_dir.ts';

const ROOT = scratchDir('media_fragment_cut');
const SECTION = 'zzfrg1';
const AV = 'zzfrg2';
const TRANSCRIPT = 'zzfrg3';
const RECORD = 1;
/** A second AV of the section, and ITS transcription — whose tags are not the first AV's. */
const OTHER_AV = 'zzfrg4';
const OTHER_TRANSCRIPT = 'zzfrg5';
/** A third AV with a TRANSLATABLE transcription: the grid's lang choice. */
const LANG_AV = 'zzfrg6';
const LANG_TRANSCRIPT = 'zzfrg7';
/** A SECOND transcription of the first AV: tag 22 at another span (ambiguous), 23 at the same. */
const SECOND_TRANSCRIPT = 'zzfrg8';
/** A VIRTUAL section of SECTION: its components are the real section's children. */
const VIRTUAL = 'zzfrg9';
const MAIN_LANG = config.lang.dataLangDefault;
const OTHER_LANG = MAIN_LANG === 'lg-fra' ? 'lg-deu' : 'lg-fra';
const CLEARED_LANG = 'lg-zzc';

/**
 * The record's transcription: four index tags, each between its own time codes.
 *  17: 0 s → 2 s (a normal entry)        18: 1 s → 23:59:00 (out-point past the source)
 *  19: 600 s → 700 s (past the source)   20: 10 s → 4 s (time codes out of order)
 * The grid reads a tag's OUT mark 100 characters past the close tag (optimize_tc.ts,
 * margin 100), so a spoken passage of that length sits between the two.
 */
const SPOKEN = 'x'.repeat(100);
const entry = (tag: number, tcIn: string, tcOut: string): string =>
	`<p>[TC_${tcIn}_TC][index-n-${tag}]said[/index-n-${tag}]${SPOKEN}[TC_${tcOut}_TC]</p>`;
const TRANSCRIPT_TEXT = [
	entry(17, '00:00:00.000', '00:00:02.000'),
	entry(18, '00:00:01.000', '23:59:00.000'),
	entry(19, '00:10:00.000', '00:11:40.000'),
	entry(20, '00:00:10.000', '00:00:04.000'),
	entry(22, '00:00:00.000', '00:00:01.000'),
	entry(23, '00:00:00.000', '00:00:01.000'),
].join('');

const S = situation({
	name: 'av fragment cut (RCZ-123)',
	tld: 'zzfrg',
	nodes: [
		// test24 = the matrix_test table
		{ tipo: SECTION, parent: 'test1', model: 'section', relations: [{ tipo: 'test24' }] },
		{ tipo: AV, parent: SECTION, model: 'component_av' },
		{ tipo: TRANSCRIPT, parent: SECTION, model: 'component_text_area', relations: [{ tipo: AV }] },
		{ tipo: OTHER_AV, parent: SECTION, model: 'component_av' },
		{
			tipo: OTHER_TRANSCRIPT,
			parent: SECTION,
			model: 'component_text_area',
			relations: [{ tipo: OTHER_AV }],
		},
		{ tipo: LANG_AV, parent: SECTION, model: 'component_av' },
		{
			tipo: LANG_TRANSCRIPT,
			parent: SECTION,
			model: 'component_text_area',
			is_translatable: true,
			relations: [{ tipo: LANG_AV }],
		},
		{
			tipo: SECOND_TRANSCRIPT,
			parent: SECTION,
			model: 'component_text_area',
			relations: [{ tipo: AV }],
		},
		{ tipo: VIRTUAL, parent: 'test1', model: 'section', relations: [{ tipo: SECTION }] },
	],
	records: [
		{
			section_tipo: VIRTUAL,
			section_id: RECORD,
			columns: {
				string: {
					[TRANSCRIPT]: [
						{ id: 1, lang: 'lg-nolan', value: entry(40, '00:00:03.000', '00:00:04.000') },
					],
				},
			},
		},
		{
			section_tipo: SECTION,
			section_id: RECORD,
			columns: {
				string: {
					[TRANSCRIPT]: [{ id: 1, lang: 'lg-nolan', value: TRANSCRIPT_TEXT }],
					[OTHER_TRANSCRIPT]: [
						{ id: 1, lang: 'lg-nolan', value: entry(21, '00:00:00.000', '00:00:01.000') },
					],
					// OTHER_LANG stored FIRST: a lookup that takes any lang holding the tag
					// picks it; the grid's choice for an absent lang is MAIN_LANG.
					[LANG_TRANSCRIPT]: [
						{ id: 1, lang: OTHER_LANG, value: entry(30, '00:00:07.000', '00:00:08.000') },
						{ id: 2, lang: MAIN_LANG, value: entry(30, '00:00:05.000', '00:00:06.000') },
						// a cleared translation: the item stays, with no text
						{ id: 3, lang: CLEARED_LANG, value: '<p></p>' },
					],
					[SECOND_TRANSCRIPT]: [
						{
							id: 1,
							lang: 'lg-nolan',
							value:
								entry(22, '00:00:00.000', '00:00:02.000') +
								entry(23, '00:00:00.000', '00:00:01.000'),
						},
					],
				},
			},
		},
	],
});

const av = mustGet(mediaTypeOf('component_av'), 'av spec');
const identity = { componentTipo: AV, sectionTipo: SECTION, sectionId: RECORD, lang: null };
const pathOpts = { initialMediaPath: '', maxItemsFolder: 1000, mediaRoot: ROOT };
const HAVE_FFMPEG = existsSync(config.media.binaries.ffmpeg);

beforeAll(async () => {
	await ensureSituation(S);
	resetMediaRoot(ROOT);
});
afterAll(async () => {
	await dropSituation(S);
	rmSync(ROOT, { recursive: true, force: true });
});

function request(tagId: string, extra: { watermark?: boolean; quality?: string } = {}) {
	return {
		spec: av,
		identity,
		pathOpts,
		quality: extra.quality ?? av.defaultQuality,
		tagId,
		lang: 'lg-eng',
		canReadTranscription: async () => true,
		watermark: extra.watermark ?? false,
	};
}

/** A resolve target on the record; every transcription readable unless said. */
function target(
	avTipo: string,
	tagId: string,
	lang = 'lg-eng',
	canRead: (textTipo: string) => Promise<boolean> = async () => true,
) {
	return { sectionTipo: SECTION, sectionId: RECORD, avTipo, tagId, lang, canRead };
}

function sourcePath(): string {
	return buildMediaLocation(av, identity, av.defaultQuality, av.defaultExtension, pathOpts)
		.absolutePath;
}

/** A placeholder source (the refusals below happen before any ffmpeg). */
function plantSource(): void {
	resetMediaRoot(ROOT);
	mkdirSync(dirname(sourcePath()), { recursive: true });
	writeFileSync(sourcePath(), 'not-really-video');
}

/** Synthesize a 3 s test-pattern clip at the record's default quality. */
async function synthesizeSource(): Promise<void> {
	resetMediaRoot(ROOT);
	mkdirSync(dirname(sourcePath()), { recursive: true });
	await runBinary(
		[
			config.media.binaries.ffmpeg,
			'-y',
			'-f',
			'lavfi',
			'-i',
			'testsrc=size=320x240:duration=3',
			'-f',
			'lavfi',
			'-i',
			'sine=frequency=440:duration=3',
			'-shortest',
			sourcePath(),
		],
		{ nice: false },
	);
	if (!existsSync(sourcePath())) throw new Error('ffmpeg wrote no clip');
}

/** Run a cut while recording the (start, duration) ffmpeg is handed. */
async function cutRecording(tagId: string): Promise<{ starts: string[]; durations: number[] }> {
	const starts: string[] = [];
	const durations: number[] = [];
	const real = ffmpeg.buildFragmentArgv;
	const spy = spyOn(ffmpeg, 'buildFragmentArgv').mockImplementation(
		(source, target, startTc, durationSeconds) => {
			starts.push(String(startTc));
			durations.push(Number(durationSeconds));
			return real(source, target, startTc, durationSeconds);
		},
	);
	try {
		await buildAvFragment(request(tagId));
	} finally {
		spy.mockRestore();
	}
	return { starts, durations };
}

describe('RCZ-123 B: the span is the record’s index tag', () => {
	test('the tag resolves to the seconds the grid row shows', async () => {
		const span = await resolveIndexTagSpan(target(AV, '17'));
		expect(span).toEqual({ tcInSeconds: 0, tcOutSeconds: 2 });
	});

	test('the text is the one the grid shows for the request lang: that lang, else DATA_LANG_DEFAULT', async () => {
		expect(await resolveIndexTagSpan(target(LANG_AV, '30', OTHER_LANG))).toEqual({
			tcInSeconds: 7,
			tcOutSeconds: 8,
		});
		expect(await resolveIndexTagSpan(target(LANG_AV, '30', MAIN_LANG))).toEqual({
			tcInSeconds: 5,
			tcOutSeconds: 6,
		});
		// a lang with no text: the grid falls back to DATA_LANG_DEFAULT, never to
		// whichever stored lang happens to hold the tag first
		expect(await resolveIndexTagSpan(target(LANG_AV, '30', 'lg-zzz'))).toEqual({
			tcInSeconds: 5,
			tcOutSeconds: 6,
		});
		// nor does a CLEARED translation hide the tag (RDA-180)
		expect(await resolveIndexTagSpan(target(LANG_AV, '30', CLEARED_LANG))).toEqual({
			tcInSeconds: 5,
			tcOutSeconds: 6,
		});
	});

	test('a transcription the caller cannot read answers exactly as one without the tag', async () => {
		const denied = target(AV, '17', 'lg-eng', async () => false);
		await expect(resolveIndexTagSpan(denied)).rejects.toThrow(
			/tag 17 is not an index tag of this record's transcription/,
		);
		const consulted: string[] = [];
		await resolveIndexTagSpan(
			target(AV, '17', 'lg-eng', async (tipo: string) => {
				consulted.push(tipo);
				return tipo === TRANSCRIPT;
			}),
		);
		expect(consulted.sort()).toEqual([SECOND_TRANSCRIPT, TRANSCRIPT].sort());
	});

	test('a VIRTUAL section finds the transcription among its real section’s components', async () => {
		expect(await resolveIndexTagSpan({ ...target(AV, '40'), sectionTipo: VIRTUAL })).toEqual({
			tcInSeconds: 3,
			tcOutSeconds: 4,
		});
	});

	test('two transcriptions marking the tag at different spans: refused; at the same span: cut', async () => {
		await expect(resolveIndexTagSpan(target(AV, '22'))).rejects.toThrow(/different spans/);
		expect(await resolveIndexTagSpan(target(AV, '23'))).toEqual({
			tcInSeconds: 0,
			tcOutSeconds: 1,
		});
	});

	test('the download_fragment handler passes the request lang and THIS caller’s read law to the core', async () => {
		const captured: { lang?: string; canRead?: (tipo: string) => Promise<boolean> } = {};
		const core = spyOn(fragmentModule, 'buildAvFragment').mockImplementation(async (req) => {
			captured.lang = req.lang;
			captured.canRead = req.canReadTranscription;
			return { url: 'x', absolutePath: 'x' } as never;
		});
		// THIS request's principal: a fresh object (a re-resolved or cached principal is
		// another object), so `toBe` proves the law judges the caller and nobody else.
		const caller = { ...(await permissions.resolvePrincipal(-1)) };
		const asked: unknown[][] = [];
		const law = spyOn(permissions, 'getRecordComponentPermission').mockImplementation(
			async (principal, sectionTipo, tipo, sectionId) => {
				asked.push([principal, sectionTipo, tipo, sectionId]);
				return principal === caller && tipo === SECOND_TRANSCRIPT ? 1 : 0;
			},
		);
		try {
			await mustGet(componentAvApiActions.download_fragment, 'action')(
				{
					action: 'download_fragment',
					source: {
						tipo: AV,
						section_tipo: SECTION,
						section_id: RECORD,
						tag_id: '17',
						lang: OTHER_LANG,
					},
					options: {},
				} as never,
				{
					requestId: 'rcz123',
					clientIp: '127.0.0.1',
					principal: caller,
				} as unknown as ApiRequestContext,
			);
			expect(captured.lang).toBe(OTHER_LANG);
			asked.length = 0;
			expect(await captured.canRead?.(TRANSCRIPT)).toBe(false);
			expect(await captured.canRead?.(SECOND_TRANSCRIPT)).toBe(true);
			expect(asked).toHaveLength(2);
			for (const [principal, sectionTipo, , sectionId] of asked) {
				expect(principal).toBe(caller);
				expect([sectionTipo, Number(sectionId)]).toEqual([SECTION, RECORD]);
			}
			expect(asked.map((call) => call[2])).toEqual([TRANSCRIPT, SECOND_TRANSCRIPT]);
		} finally {
			core.mockRestore();
			law.mockRestore();
		}
	});

	// RDA-280: every refusal reached the client as 500 media.action_failed, although the
	// contract and the API page name its code and its sentence says what to repair.
	test('the ACTION answers a refusal with its own code and sentence; a failure stays media.action_failed', async () => {
		plantSource();
		const ask = async (tag_id: string, options: Record<string, unknown> = {}) =>
			mustGet(componentAvApiActions.download_fragment, 'action')(
				{
					action: 'download_fragment',
					source: { tipo: AV, section_tipo: SECTION, section_id: RECORD, tag_id, lang: 'lg-eng' },
					options,
				} as never,
				{
					requestId: 'rda280',
					clientIp: '127.0.0.1',
					principal: await permissions.resolvePrincipal(-1),
				} as unknown as ApiRequestContext,
			).then(
				() => null,
				(error: { code?: string; publicMessage?: string }) => error,
			);
		const core = fragmentModule.buildAvFragment;
		const scratch = spyOn(fragmentModule, 'buildAvFragment').mockImplementation((req) =>
			core({ ...req, pathOpts }),
		);
		try {
			expect((await ask('99'))?.code).toBe('media.invalid_timecode');
			expect((await ask('20'))?.publicMessage).toContain('no time to cut');
			expect((await ask('x_1'))?.code).toBe('media.invalid_identifier');
			const master = mustGet(av.masterQualities[0], 'av master tier');
			expect((await ask('17', { quality: master }))?.code).toBe('media.invalid_quality');
			scratch.mockImplementation(async () => {
				throw new Error('/srv/media/av/404/x.mp4: engine died');
			});
			const failure = await ask('17');
			expect(failure?.code).toBe('media.action_failed');
			expect(failure?.publicMessage).toBeUndefined();
		} finally {
			scratch.mockRestore();
		}
	});

	test.if(HAVE_FFMPEG)(
		'a watermark on an audio-only recording is refused before any cut (RDA-266)',
		async () => {
			resetMediaRoot(ROOT);
			mkdirSync(dirname(sourcePath()), { recursive: true });
			await runBinary(
				[
					config.media.binaries.ffmpeg,
					...['-y', '-f', 'lavfi', '-i', 'sine=duration=3', '-c:a', 'aac', sourcePath()],
				],
				{ nice: false },
			);
			const still = fragmentModule.watermarkFilePath(ROOT);
			mkdirSync(dirname(still), { recursive: true });
			writeFileSync(still, 'png');
			const cut = spyOn(ffmpeg, 'buildFragmentArgv');
			try {
				await expect(buildAvFragment(request('17', { watermark: true }))).rejects.toMatchObject({
					code: 'media.unsupported_operation',
				});
				expect(cut).not.toHaveBeenCalled();
			} finally {
				cut.mockRestore();
			}
			expect((await buildAvFragment(request('17'))).url).toContain('/fragments/');
		},
	);

	test('a tag the record does not hold is refused before any spawn', async () => {
		plantSource();
		const run = spyOn(ffmpeg, 'buildFragmentArgv');
		try {
			await expect(buildAvFragment(request('99'))).rejects.toThrow(/not an index tag/);
			expect(run).not.toHaveBeenCalled();
		} finally {
			run.mockRestore();
		}
	});

	test('a tag of ANOTHER AV’s transcription is not this AV’s index', async () => {
		expect(await resolveIndexTagSpan(target(OTHER_AV, '21'))).toEqual({
			tcInSeconds: 0,
			tcOutSeconds: 1,
		});
		await expect(resolveIndexTagSpan(target(AV, '21'))).rejects.toThrow(/not an index tag/);
	});

	test('a tag whose time codes are out of order is refused before any spawn', async () => {
		plantSource();
		await expect(buildAvFragment(request('20'))).rejects.toThrow(/no time to cut/);
	});

	test('a watermark request with no watermark file on disk fails LOUDLY', async () => {
		plantSource();
		await expect(buildAvFragment(request('17', { watermark: true }))).rejects.toThrow(/watermark/i);
	});

	test('a MASTER tier is never a fragment source (RCX-099): refused before any spawn', async () => {
		const master = mustGet(av.masterQualities[0], 'av master tier');
		await expect(buildAvFragment(request('17', { quality: master }))).rejects.toThrow(
			/master tier/,
		);
	});

	test.if(HAVE_FFMPEG)(
		'the cut is the tag’s span: ffmpeg is handed the tag’s in-point and length (needs ffmpeg)',
		async () => {
			await synthesizeSource();
			const { starts, durations } = await cutRecording('17');
			expect(starts).toEqual(['00:00:00.000']);
			expect(durations).toEqual([2]);
		},
	);

	test.if(HAVE_FFMPEG)(
		'bounded by the SOURCE too (RCX-099): an in-point past its end is refused, a far out-point clamped (needs ffmpeg)',
		async () => {
			await synthesizeSource();
			await expect(buildAvFragment(request('19'))).rejects.toThrow(/past the end/);
			const { durations } = await cutRecording('18');
			expect(durations.length).toBeGreaterThan(0);
			for (const duration of durations) expect(duration).toBeLessThan(3);
		},
	);

	for (const ending of ['removed', 'replaced'] as const) {
		test.if(HAVE_FFMPEG)(
			`a recording ${ending} during the cut publishes no clip of it (RDA-730; needs ffmpeg)`,
			async () => {
				await synthesizeSource();
				const real = ffmpeg.buildFragmentArgv;
				// the argv is built right before the spawn: the door that ends the recording runs here
				const spy = spyOn(ffmpeg, 'buildFragmentArgv').mockImplementation((...args) => {
					const kept = `${sourcePath()}.kept.mp4`;
					renameSync(sourcePath(), kept);
					if (ending === 'replaced') writeFileSync(sourcePath(), 'another recording');
					return real(kept, args[1], args[2], args[3]);
				});
				try {
					await expect(buildAvFragment(request('17'))).rejects.toMatchObject({
						code: 'media.file_not_found',
					});
				} finally {
					spy.mockRestore();
				}
				const kept = `${basename(sourcePath())}.kept.mp4`;
				const listing = readdirSync(dirname(sourcePath()), { recursive: true });
				expect(listing.filter((name) => name !== basename(sourcePath())).sort()).toEqual(
					[kept, 'fragments'].sort(), // the folder was made, and holds no clip
				);
			},
		);
	}

	for (const watermark of [false, true]) {
		test.if(HAVE_FFMPEG)(
			`a real ${watermark ? 'watermarked ' : ''}cut lands in fragments/ and leaves no debris (needs ffmpeg)`,
			async () => {
				await synthesizeSource();
				if (watermark) {
					const mark = watermarkFilePath(ROOT);
					mkdirSync(dirname(mark), { recursive: true });
					writeFileSync(
						mark,
						Buffer.from(
							'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
							'base64',
						),
					);
				}
				const outcome = await buildAvFragment(request('17', { watermark }));
				expect(existsSync(outcome.absolutePath)).toBe(true);
				// named by its content: tag 17's span (0 → 2 s) and the watermark
				const name = `fragment_${AV}_${SECTION}_${RECORD}_17_0-2000${watermark ? '_wm' : ''}.mp4`;
				expect(outcome.url.endsWith(`/fragments/${name}`)).toBe(true);
				// exactly the cut: no temp of the cut or the watermark pass is left behind
				expect(readdirSync(dirname(outcome.absolutePath))).toEqual([name]);
			},
		);
	}
});

describe('the temp predicate is the writer’s grammar', () => {
	test('isTempSiblingName(tempSibling(x)) round-trips; final names are not temps', () => {
		for (const target of ['/m/a/fragment_x_17_0-2000.mp4', '/m/a/plain', '/m/a/x.tar.gz']) {
			expect(isTempSiblingName(basename(tempSibling(target)))).toBe(true);
			expect(isTempSiblingName(basename(target))).toBe(false);
		}
		expect(isTempSiblingName('fragment_x_17.tmp.notes.mp4')).toBe(false);
	});
});

describe('a cut file is named by its content (review of 74bf4ef1ea)', () => {
	test('another span or the watermark is another name; none parses to a record', () => {
		const plain = { tcInSeconds: 0, tcOutSeconds: 2, watermark: false };
		const names = [
			fragmentFileName(identity, '17', 'mp4', plain),
			fragmentFileName(identity, '17', 'mp4', { ...plain, tcInSeconds: 5, tcOutSeconds: 6 }),
			fragmentFileName(identity, '17', 'mp4', { ...plain, watermark: true }),
		];
		expect(new Set(names).size).toBe(3);
		expect(names[0]).toBe(`fragment_${AV}_${SECTION}_${RECORD}_17_0-2000.mp4`);
		for (const name of names) expect(stemRecord(name.replace(/\.mp4$/, ''))).toBeNull();
	});
});

describe('RCZ-123 A: fragments/ is a byte budget', () => {
	/** `count` planted fragments of `bytes` each, oldest first, plus the one just cut. */
	function plantFolder(
		count: number,
		bytes: number,
	): { folder: string; keep: string; planted: string[] } {
		resetMediaRoot(ROOT);
		const keep = fragmentLocation(
			av,
			identity,
			av.defaultQuality,
			'17',
			'mp4',
			pathOpts,
		).absolutePath;
		const folder = dirname(keep);
		mkdirSync(folder, { recursive: true });
		const planted = Array.from({ length: count }, (_, index) => {
			const path = join(folder, `fragment_${AV}_${SECTION}_${RECORD}_${String(100 + index)}.mp4`);
			writeFileSync(path, Buffer.alloc(bytes));
			const seconds = 1_700_000_000 + index;
			utimesSync(path, seconds, seconds);
			return path;
		});
		writeFileSync(keep, Buffer.alloc(bytes));
		return { folder, keep, planted };
	}

	test('the oldest go until the folder fits the budget; the cut just made stays', () => {
		const { folder, keep, planted } = plantFolder(10, 100);
		// budget 450: the cut (100) + the three newest (300) fit, a fourth would not
		expect(pruneFragmentFolder(folder, keep, 450)).toBe(7);
		const left = readdirSync(folder).sort();
		expect(left).toContain(basename(keep));
		expect(left).toHaveLength(4);
		for (const path of planted.slice(7)) expect(existsSync(path)).toBe(true);
		for (const path of planted.slice(0, 7)) expect(existsSync(path)).toBe(false);
	});

	test('the cut just made stays even when it alone is over the budget', () => {
		const { folder, keep } = plantFolder(3, 100);
		expect(pruneFragmentFolder(folder, keep, 50)).toBe(3);
		expect(readdirSync(folder)).toEqual([basename(keep)]);
	});

	test('the file count stays bounded inside a large budget', () => {
		const { folder, keep } = plantFolder(FRAGMENT_FOLDER_MAX + 6, 1);
		pruneFragmentFolder(folder, keep, 1024 ** 3);
		expect(readdirSync(folder)).toHaveLength(FRAGMENT_FOLDER_MAX);
	});

	// THE CALL SITE (review of 1fc61a2df7): a REAL cut prunes its folder with the
	// CONFIGURED budget. Sparse files (apparent size, no disk) put the folder past the
	// 2 GiB default; FRAGMENT_FOLDER_MAX + 6 small ones put it past the count.
	test.if(HAVE_FFMPEG)(
		'a real cut prunes its folder with the configured byte budget and count (needs ffmpeg)',
		async () => {
			await synthesizeSource();
			const keep = fragmentLocation(
				av,
				identity,
				av.defaultQuality,
				'17',
				'mp4',
				pathOpts,
			).absolutePath;
			const folder = dirname(keep);
			mkdirSync(folder, { recursive: true });
			const plant = (name: string, bytes: number, age: number): string => {
				const path = join(folder, `fragment_${AV}_${SECTION}_${RECORD}_${name}.mp4`);
				const fd = openSync(path, 'w');
				ftruncateSync(fd, bytes);
				closeSync(fd);
				utimesSync(path, 1_700_000_000 + age, 1_700_000_000 + age);
				return path;
			};
			// Three 1 GiB fragments, oldest first: with the cut, only the newest fits 2 GiB.
			const GIB = 1024 ** 3;
			const big = [plant('900', GIB, 0), plant('901', GIB, 1), plant('902', GIB, 2)];
			const outcome = await buildAvFragment(request('17'));
			expect(existsSync(outcome.absolutePath)).toBe(true);
			expect(big.map((path) => existsSync(path))).toEqual([false, false, true]);
			// The count bound through the same call.
			for (const path of big) rmSync(path, { force: true });
			const small = Array.from({ length: FRAGMENT_FOLDER_MAX + 6 }, (_, i) =>
				plant(String(200 + i), 1, i),
			);
			await buildAvFragment(request('17'));
			expect(readdirSync(folder)).toHaveLength(FRAGMENT_FOLDER_MAX);
			expect(existsSync(mustGet(small[0], 'oldest'))).toBe(false);
		},
		60_000,
	);

	test('another cut IN PROGRESS is never evicted under it; a day-old temp is debris and goes', () => {
		const { folder, keep } = plantFolder(0, 100);
		// the WRITER's own temp names (atomic.ts tempSibling), never hand-spelled
		const live = tempSibling(join(folder, `fragment_${AV}_${SECTION}_${RECORD}_18.mp4`));
		const debris = tempSibling(join(folder, `fragment_${AV}_${SECTION}_${RECORD}_19.mp4`));
		writeFileSync(live, Buffer.alloc(1000));
		writeFileSync(debris, Buffer.alloc(10));
		const old = (Date.now() - FRAGMENT_TEMP_DEBRIS_AGE_MS - 60_000) / 1000;
		utimesSync(debris, old, old);
		// budget 150: the live temp (1000 bytes) would be the first to go if it counted
		expect(pruneFragmentFolder(folder, keep, 150)).toBe(1);
		expect(existsSync(live)).toBe(true);
		expect(existsSync(debris)).toBe(false);
		expect(existsSync(keep)).toBe(true);
	});

	test('the configured budget is the catalog default (2 GiB)', () => {
		expect(config.media.fragmentCacheBytes).toBe(2 * 1024 ** 3);
	});
});
