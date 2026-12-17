/**
 * TODO-108 — the Publication API v2 AV endpoints read the shape Dédalo's oral-history diffusion
 * PUBLISHES (the one API v1 reads), not an invented one.
 *
 * Before: both endpoints answered 400 on every real publication — they read the transcription
 * from the interview, joined media and speakers on EQUAL section_id, selected an `image` column
 * no publication has, and listed the terms from fixed `ts_*` tables.
 * Now: the locator names the AUDIOVISUAL record (its own transcription, `video` path and
 * `subtitles` URL, one row per lang); the interview is found through its JSON relation (interview
 * 62 → tapes 84, 85), its informants through theirs; the thesaurus tables are discovered by
 * shape (a NON-default name here); the tag passage is cut between its index marks; media URLs
 * keep a stored path as is, the posterframe is derived from the video. A publication without
 * the AV shape answers 501 av-not-configured.
 * Wire: WC-2026-12-07-publication-api-v2-av-fragments-canonical-schema.
 *
 * Real driver (JSON_CONTAINS, JSON_TABLE, INFORMATION_SCHEMA discovery): the lane's suite
 * MariaDB (requireSuiteMariadb), scratch tables `api_av_*` in the zzd situation's first target
 * database, dropped after; the API runs in a SUBPROCESS from its own tree (never an engine
 * import), every AV_* key set explicitly (a local .env in the API tree must not decide).
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { readEnv } from '../../src/config/env.ts';
import { getTargetPool } from '../../src/diffusion/targets/mariadb/db.ts';
import { requireSuiteMariadb } from '../helpers/suite_mariadb.ts';
import { zzdTargetDatabases } from '../helpers/zzd_diffusion_fixture.ts';

const TARGET_DATABASE = zzdTargetDatabases()[0] as string;
const API_DIR = join(import.meta.dir, '..', '..', 'publication', 'server_api', 'v2');
const MEDIA = 'api_av_media';
const INTERVIEW = 'api_av_interview';
const INFORMANT = 'api_av_informant';
const THESAURUS = 'api_av_antropologia';

const VIDEO_84 = '/dedalo/media/av/404/test35_test3_84.mp4';
const SUBTITLES_84 = '/dedalo/publication/server_api/v1/subtitles/?section_id=84&lang=lg-spa';
const TAG = '[index-n-52-label in 52-data::data]';
const TAG_OUT = '[/index-n-52-label in 52-data::data]';
const TEXT_84 = `[TC_00:00:00.000_TC] inicio [TC_00:01:56.000_TC] antes ${TAG}la guerra empezó aquí${TAG_OUT} después [TC_00:02:10.500_TC] final`;

const DRIVER = `
import { dispatch } from './src/router';
import { closePools } from './src/db/pool';
const db = process.env.DB_NAMES;
const get = async path => { const res = await dispatch('GET', '/' + db + path); return { status: res.status, body: await res.json() }; };
const out = {
  tag: await get('/av-indexation-fragment?section_id=84&section_tipo=test3&component_tipo=test36&tag_id=52&lang=lg-spa'),
  window: await get('/av-indexation-fragment?section_id=84&tc_in=0&tc_out=100&lang=lg-spa'),
  missingTag: await get('/av-indexation-fragment?section_id=84&component_tipo=test36&tag_id=5&lang=lg-spa'),
  media: await get('/tables/${MEDIA}/records/84/av-fragments?terms=guerra&lang=lg-spa&max_characters=20'),
  interview: await get('/tables/${INTERVIEW}/records/62/av-fragments?terms=guerra&lang=lg-spa&max_characters=20&max_occurrences=5'),
  numeric: await get('/av-indexation-fragment?section_id=86&lang=lg-spa'),
};
console.log(JSON.stringify(out));
await closePools();
`;

/** One AV fragment an endpoint answers: the keys the legs read, among the rest it carries. */
interface AvFragment extends Record<string, unknown> {
	transcription: string;
	media: {
		video_url: string;
		image_url: string;
		subtitles_url: string;
		tc_in?: number;
		tc_out?: number;
	};
	speakers: unknown[];
}

/** An endpoint's answer: the HTTP status and its JSON body (a problem document when refused). */
interface Answer<Data> {
	status: number;
	body: { data: Data; type?: string };
}

/** What DRIVER prints: one answer per probed path. */
interface DriverOut {
	tag: Answer<AvFragment>;
	window: Answer<AvFragment>;
	missingTag: Answer<unknown>;
	media: Answer<AvFragment[]>;
	interview: Answer<AvFragment[]>;
	numeric: Answer<AvFragment>;
}

async function runDriver(mediaTable: string): Promise<DriverOut> {
	const child = Bun.spawn([process.execPath, '-e', DRIVER], {
		cwd: API_DIR,
		env: {
			...process.env,
			DB_SOCKET: readEnv('DEDALO_DIFFUSION_DB_SOCKET') ?? '',
			DB_HOST: '',
			DB_USER: readEnv('DEDALO_DIFFUSION_DB_USER') ?? '',
			DB_PASSWORD: readEnv('DEDALO_DIFFUSION_DB_PASSWORD') ?? '',
			DB_NAMES: TARGET_DATABASE,
			DB_STATEMENT_TIMEOUT_MS: '0',
			MCP_ENABLED: 'false',
			MEDIA_BASE_URL: '/dedalo/media',
			AV_MEDIA_TABLE: mediaTable,
			AV_TRANSCRIPTION_COLUMN: 'transcription',
			AV_VIDEO_COLUMN: 'video',
			AV_SUBTITLES_COLUMN: 'subtitles',
			AV_TABLE: INTERVIEW,
			AV_INTERVIEW_MEDIA_COLUMN: 'audiovisual',
			AV_INTERVIEW_SPEAKER_COLUMN: 'informant',
			AV_SPEAKER_TABLE: INFORMANT,
			// Empty = unset: the thesaurus tables are DISCOVERED by shape.
			AV_THESAURUS_TABLES: '',
		},
		stdout: 'pipe',
		stderr: 'pipe',
	});
	const [stdout, stderr, code] = await Promise.all([
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
		child.exited,
	]);
	const line = stdout.trim().split('\n').pop() ?? '';
	if (code !== 0 || !line.startsWith('{'))
		throw new Error(`driver exited ${code}: ${stderr.slice(-2000)} ${stdout.slice(-500)}`);
	return JSON.parse(line) as DriverOut;
}

async function dropTables(): Promise<void> {
	const pool = getTargetPool(TARGET_DATABASE);
	for (const table of [MEDIA, INTERVIEW, INFORMANT, THESAURUS])
		await pool.unsafe(`DROP TABLE IF EXISTS \`${table}\``, []);
}

let out: DriverOut;
let unconfigured: DriverOut;

beforeAll(async () => {
	await requireSuiteMariadb(import.meta.path, [TARGET_DATABASE]);
	if (!existsSync(join(API_DIR, 'node_modules')))
		throw new Error(
			'publication/server_api/v2 has no node_modules — install it: bun install --frozen-lockfile --cwd publication/server_api/v2',
		);
	await dropTables();
	const pool = getTargetPool(TARGET_DATABASE);
	await pool.unsafe(
		`CREATE TABLE \`${MEDIA}\` (section_id INT NOT NULL, lang VARCHAR(16) NOT NULL, title VARCHAR(255), video VARCHAR(255), transcription MEDIUMTEXT, duration VARCHAR(32), subtitles VARCHAR(255), PRIMARY KEY (section_id, lang)) DEFAULT CHARSET=utf8mb4`,
		[],
	);
	await pool.unsafe(
		`INSERT INTO \`${MEDIA}\` VALUES (?, ?, ?, ?, ?, ?, ?), (?, ?, ?, ?, ?, ?, ?), (?, ?, ?, ?, ?, ?, ?), (?, ?, ?, ?, ?, ?, ?)`,
		[
			84,
			'lg-spa',
			'cinta 84',
			VIDEO_84,
			TEXT_84,
			'00:02:30',
			SUBTITLES_84,
			84,
			'lg-eng',
			'tape 84',
			VIDEO_84,
			'[TC_00:00:00.000_TC] the war',
			'00:02:30',
			null,
			85,
			'lg-spa',
			'cinta 85',
			'/dedalo/media/av/404/test35_test3_85.mp4',
			'[TC_00:00:00.000_TC] otra guerra [TC_00:00:30.000_TC] fin',
			'00:01:00',
			null,
			86,
			'lg-spa',
			'cinta 86',
			'/dedalo/media/av/404/test35_test3_86.mp4',
			'[TC_00:00:00.000_TC] cinta numérica',
			'00:00:30',
			null,
		],
	);
	await pool.unsafe(
		`CREATE TABLE \`${INTERVIEW}\` (section_id INT NOT NULL, lang VARCHAR(16) NOT NULL, code VARCHAR(32), title VARCHAR(255), audiovisual TEXT, informant TEXT, PRIMARY KEY (section_id, lang)) DEFAULT CHARSET=utf8mb4`,
		[],
	);
	// 61 is a decoy: its tape 840 contains "84" as TEXT, never as a relation member.
	// 63 stores its relations as JSON NUMBERS ([86], [1]): the tape lookup must match them too.
	await pool.unsafe(
		`INSERT INTO \`${INTERVIEW}\` VALUES (?, ?, ?, ?, ?, ?), (?, ?, ?, ?, ?, ?), (?, ?, ?, ?, ?, ?), (?, ?, ?, ?, ?, ?)`,
		[
			61,
			'lg-spa',
			'E-61',
			'Decoy',
			'["840"]',
			'["9"]',
			62,
			'lg-spa',
			'E-62',
			'Entrevista',
			'["84","85"]',
			'["1","2"]',
			62,
			'lg-eng',
			'E-62',
			'Interview',
			'["84","85"]',
			'["1","2"]',
			63,
			'lg-spa',
			'E-63',
			'Numérica',
			'[86]',
			'[1]',
		],
	);
	await pool.unsafe(
		`CREATE TABLE \`${INFORMANT}\` (section_id INT NOT NULL, lang VARCHAR(16) NOT NULL, name VARCHAR(64), surname VARCHAR(64), PRIMARY KEY (section_id, lang)) DEFAULT CHARSET=utf8mb4`,
		[],
	);
	await pool.unsafe(
		`INSERT INTO \`${INFORMANT}\` VALUES (2, 'lg-spa', 'Luis', 'Gil'), (1, 'lg-spa', 'Ana', 'Ruiz'), (9, 'lg-spa', 'No', 'Es'), (1, 'lg-eng', 'Ana', 'Ruiz')`,
		[],
	);
	await pool.unsafe(
		`CREATE TABLE \`${THESAURUS}\` (term_id VARCHAR(64) NOT NULL PRIMARY KEY, term VARCHAR(255), indexation MEDIUMTEXT) DEFAULT CHARSET=utf8mb4`,
		[],
	);
	const locator = (tag: string) => ({
		section_tipo: 'test3',
		section_id: '84',
		component_tipo: 'test36',
		tag_id: tag,
	});
	await pool.unsafe(`INSERT INTO \`${THESAURUS}\` VALUES (?, 'memoria', ?), (?, 'otro', ?)`, [
		'api_av_term_7',
		JSON.stringify([locator('52')]),
		'api_av_term_8',
		JSON.stringify([locator('5')]),
	]);
	out = await runDriver(MEDIA);
	unconfigured = await runDriver('api_av_missing');
}, 120_000);

afterAll(async () => {
	await dropTables();
}, 60_000);

describe('TODO-108 — Publication API v2 AV endpoints on the published (split) schema', () => {
	test('av-indexation-fragment: the tag passage, its TC window, media, speakers and discovered terms', () => {
		expect(out.tag.status).toBe(200);
		expect(out.tag.body.data).toEqual({
			locator: {
				section_id: 84,
				section_tipo: 'test3',
				component_tipo: 'test36',
				tag_id: 52,
				tc_in: 116,
				tc_out: 130.5,
			},
			transcription: 'la guerra empezó aquí',
			media: {
				video_url: `${VIDEO_84}?vbegin=116&vend=131`,
				image_url: '/dedalo/media/av/posterframe/test35_test3_84.jpg',
				subtitles_url: `${SUBTITLES_84}&tc_in=116&tc_out=130.5`,
				tc_in: 116,
				tc_out: 130.5,
			},
			speakers: [
				{ name: 'Ana Ruiz', role: 'informant' },
				{ name: 'Luis Gil', role: 'informant' },
			],
			terms: [{ term_id: 'api_av_term_7', term: 'memoria' }],
		});
	});

	test('av-indexation-fragment: a tc window wins over the tag; an absent tag is a 404', () => {
		expect(out.window.status).toBe(200);
		expect(out.window.body.data.transcription).toBe('inicio');
		expect(out.window.body.data.media.video_url).toBe(`${VIDEO_84}?vbegin=0&vend=100`);
		expect(out.missingTag.status).toBe(404);
	});

	test('av-fragments on the audiovisual table: that record, its own media', () => {
		expect(out.media.status).toBe(200);
		expect(out.media.body.data).toHaveLength(1);
		const fragment = out.media.body.data[0];
		expect(fragment?.transcription).toContain('<mark>guerra</mark>');
		expect(fragment?.media.video_url.startsWith(`${VIDEO_84}?vbegin=`)).toBe(true);
		expect(fragment?.media.image_url).toBe('/dedalo/media/av/posterframe/test35_test3_84.jpg');
		expect(fragment?.media.subtitles_url.startsWith(`${SUBTITLES_84}&tc_in=`)).toBe(true);
	});

	test('av-fragments on the interview: every related tape, each fragment with its tape’s media', () => {
		expect(out.interview.status).toBe(200);
		expect(
			out.interview.body.data.map((fragment) => fragment.media.video_url.split('?')[0]),
		).toEqual([VIDEO_84, '/dedalo/media/av/404/test35_test3_85.mp4']);
		expect(out.interview.body.data[1]?.media.subtitles_url).toBe('');
	});

	test('av-indexation-fragment: an interview relation stored as JSON numbers still yields its speakers', () => {
		expect(out.numeric.status).toBe(200);
		expect(out.numeric.body.data.transcription).toBe('cinta numérica');
		expect(out.numeric.body.data.speakers).toEqual([{ name: 'Ana Ruiz', role: 'informant' }]);
	});

	test('a database without the AV media table: 501 av-not-configured on both endpoints', () => {
		for (const key of ['tag', 'interview'] as const) {
			expect(unconfigured[key].status).toBe(501);
			expect(unconfigured[key].body.type).toBe('https://dedalo.dev/api/problems/av-not-configured');
		}
		// Any other table that carries the transcription itself is still searched (no media join).
		expect(unconfigured.media.status).toBe(200);
		expect(unconfigured.media.body.data[0]?.media.video_url.startsWith(`${VIDEO_84}?vbegin=`)).toBe(
			true,
		);
	});
});
