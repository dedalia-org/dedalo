/**
 * RESTRICTED_TERMS of the Publication API v2: what a QUESTION may tell about a hidden passage.
 * Wire: WC-2026-12-26-publication-api-v2-restricted-passages.
 *
 * The measure is not a list of guards but the outcome: the same publication is written TWICE,
 * differing only in the hidden words (same length), and every request — records, filters of each
 * operator, sorts, counts, searches of one and several words, resolved relations, fragments, one
 * passage, a batch, the MCP tools — must answer byte for byte the same both times, with none of
 * the hidden words. A control leg runs the same requests with the setting off: they must differ,
 * or the comparison would prove nothing.
 *
 * Real driver (REGEXP, MATCH … AGAINST and its idf, collations): the lane's suite MariaDB, scratch
 * tables `api_rst_*` in the zzd situation's first target database, dropped after; the API runs in
 * a SUBPROCESS from its own tree (never an engine import).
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
const TAPE = 'api_rst_tape';
const INTERVIEW = 'api_rst_interview';
const TERMS = 'api_rst_terms';
const LINKS = 'api_rst_links';
const KEYLESS = 'api_rst_keyless';
const WORDS = 'api_rst_words';

/** The two sets of hidden words: same lengths, both also asked for. */
const HIDDEN = { one: 'zarzamora', two: 'trinchera' };

/** Every request; `W` is replaced by each hidden word in turn, so both readings ask both words. */
/** Record 1 holds the hidden word; the others, every way the words of the searches below may stand. */
const WORD_TEXTS = [
	'alpha',
	'beta',
	'alpha beta',
	'gamma',
	'alpha gamma',
	'beta gamma',
	'alpha beta gamma',
	'alpha, beta',
	'beta alpha',
	'alpha the beta',
	'alpha x beta',
	'ALPHA Bétà',
	"l'avi alphabet",
	'alpha <b>beta</b>',
	'alpha beta betagamma',
	'the alpha beta',
	'alpha beta the',
	'straße nueva',
	'strasse nueva',
];

/** Where the two do not find the same (word-search.ts), with what each one finds. */
const DIFFERENCES: Record<string, { v2: string[]; mariadb: string[] }> = {
	'"straße nueva"': { v2: ['straße nueva'], mariadb: ['straße nueva', 'strasse nueva'] },
	'+l’avi': { v2: ["l'avi alphabet"], mariadb: [] },
	'+"gamma" -beta* beta*': {
		v2: ['gamma', 'alpha gamma'],
		mariadb: ['gamma', 'alpha gamma', 'beta gamma', 'alpha beta gamma'],
	},
	'+the (+"betagamma")': { v2: [], mariadb: ['alpha beta betagamma'] },
};

/** The language of a boolean search, asked of MariaDB as it is and, over a hidden record, word by word. */
const SEARCHES = [
	// First, each form with the same word in all its places: two equal operands, the first time a
	// statement runs, are one lookup for as long as its connection lives. The forms come again below.
	...['alpha alpha', '+beta +beta', 'alpha -alpha', '+beta +betá', '+gamma +gamma +gamma'],
	...['+alpha +beta +gamma', '+(alpha alpha) +alpha', '+"alpha beta" +beta'],
	...['alpha', 'alpha beta', '+alpha beta', '+alpha +beta', 'alpha -beta', '-beta alpha', '-beta'],
	...['+alpha -beta gamma', '+alpha +(beta gamma)', '(+alpha beta) gamma', 'alpha -(beta gamma)'],
	...['alpha -(+beta +gamma)', '+alpha +(-beta)', '+alpha (-beta)', '(-beta alpha)', '((alpha))'],
	...['+(alpha -beta) +gamma', '(alpha -beta) gamma', '-(-beta) alpha', '+(alpha) +(beta)'],
	...['+(+alpha +(beta gamma)) -gamma', '-(alpha beta) gamma', '+ alpha', 'alp*', '+alph* -bet*'],
	...['alpha,beta', '+alpha,beta', 'alpha-beta', 'alpha+beta', "l'avi", "+l'avi", 'beta;gamma'],
	...['+the +alpha', 'the alpha', '+x +alpha', '-x alpha', 'alpha & beta', 'alpha*beta', 'missing'],
	...['"alpha beta"', '"alpha the beta"', '"alpha x beta"', '"ALPHA beta"', '"beta, alpha"'],
	...['"alpha beta" gamma', '+"alpha beta" +gamma', '-"alpha beta" alpha', '"beta alpha"'],
	...['"the alpha"', '"alpha the"', '"x the alpha beta"', '"alpha beta the"', '"x the"'],
	...[
		'+("alpha beta" gamma) -"beta gamma"',
		'"alpha beta gamma"',
		'"alpha*"',
		'betá',
		'straße',
		'strasse',
	],
];
const searchPath = (q: string) => `/tables/${WORDS}/search?limit=100&q=${encodeURIComponent(q)}`;

const REQUESTS = [
	...SEARCHES.map(searchPath),
	...Object.keys(DIFFERENCES).map(searchPath),
	`/tables/${WORDS}/search?count=true&q=%2BW%20%2Balpha`,
	`/tables/${WORDS}/search?count=true&q=alpha%20-W`,
	`/tables/${TAPE}/records?count=true&sort=section_id,lang`,
	`/tables/${TAPE}/records?fields=transcription&sort=section_id,lang`,
	`/tables/${TAPE}/records?sort=transcription,section_id,lang&fields=section_id`,
	`/tables/${TAPE}/records?sort=-transcription,section_id,lang&fields=section_id`,
	// Every operator of the filter language but the two that ask only whether there is a text.
	...['like', 'ne', 'gt', 'gte', 'lt', 'lte', 'eq'].map(
		(operator) =>
			`/tables/${TAPE}/records?count=true&sort=section_id,lang&filter[transcription][${operator}]=${operator === 'like' ? '%25W%25' : '[index-n-7]W'}`,
	),
	`/tables/${TAPE}/records?count=true&filter[note][in]=W,[index-n-7]W[/index-n-7]`,
	`/tables/${TAPE}/records?count=true&filter[note][not_in]=W,[index-n-7]W[/index-n-7]`,
	`/tables/${TAPE}/records?count=true&filter[transcription][like]=%25publica%25`,
	`/tables/${TAPE}/records?count=true&filter[transcription][is_not_null]=1`,
	`/tables/${TAPE}/search?q=W&count=true`,
	`/tables/${TAPE}/search?q=publica%20W&count=true`,
	`/tables/${TAPE}/search?q=%2Bpublica%20-W&count=true`,
	`/tables/${TAPE}/search?q=zarzamora%20trinchera&count=true`,
	`/tables/${TAPE}/search?q=zarz*&count=true`,
	`/tables/${TAPE}/search?q=%22publica%20W%22&count=true`,
	`/tables/${TAPE}/search?q=%22publica%20publica%20trinchera%22&count=true`,
	`/tables/${TAPE}/records/84?lang=lg-spa`,
	`/tables/${TAPE}/records/84/fragments?terms=W,publica&lang=lg-spa`,
	`/tables/${TAPE}/records/84/av-fragments?terms=W,publica&lang=lg-spa`,
	`/tables/${INTERVIEW}/records?count=true&filter[tapes_text][like]=%25W%25`,
	`/tables/${INTERVIEW}/records?resolve_relations=${encodeURIComponent('{"tapes":"api_rst_tape"}')}`,
	`/tables/${INTERVIEW}/records/62/av-fragments?terms=W,publica`,
	`/tables/${LINKS}/records?resolve_relations=${encodeURIComponent('{"word":"api_rst_tape.note"}')}`,
	// The public text of a tape, equal to the hidden note of two others: no notice says they match.
	`/tables/${TAPE}/records?filter[section_id]=89&resolve_relations=${encodeURIComponent('{"transcription":"api_rst_tape.note"}')}`,
	`/tables/${TAPE}/records?count=true&filter[joined][like]=%25W%25`,
	`/tables/${TAPE}/records?sort=-joined&fields=section_id`,
	`/tables/${TAPE}/records?count=true&filter[extra][like]=%25W%25`,
	`/tables/${TAPE}/records?fields=joined,extra&filter[section_id][in]=88|89`,
	`/tables/${KEYLESS}/records`,
	`/tables/${KEYLESS}/records?count=true&filter[copy][like]=%25W%25`,
	`/av-indexation-fragment?section_id=84&component_tipo=test36&tag_id=7&lang=lg-spa`,
	`/av-indexation-fragment?section_id=84&component_tipo=test36&tag_id=8&lang=lg-spa`,
	`/av-indexation-fragment?section_id=84&component_tipo=test36&tag_id=9&lang=lg-spa`,
	`/av-indexation-fragment?section_id=84&tc_in=0&tc_out=15&lang=lg-spa`,
];

const DRIVER = `
import { dispatch } from './src/router';
import { closePools } from './src/db/pool';
import { handleToolCall } from './src/mcp/tools';
const db = process.env.DB_NAMES;
const requests = JSON.parse(process.env.RST_REQUESTS);
const out = {};
for (const word of ['zarzamora', 'trinchera']) {
  for (const request of requests) {
    const path = '/' + db + request.replaceAll('W', word);
    const res = await dispatch('GET', path);
    const body = await res.json();
    // Whatever stands beside the data — totals, notices — is an answer too.
    const { data, ...beside } = body;
    out[word + ' ' + request] = { status: res.status, body: data ?? body, total: body.pagination?.total ?? null, beside };
  }
  const tool = async (name, args) => { out[word + ' MCP ' + name] = { status: 200, body: await handleToolCall(name, { db, ...args }) }; };
  await tool('count_records', { table: '${TAPE}', q: word });
  await tool('fulltext_search', { table: '${TAPE}', q: 'publica ' + word });
  await tool('get_text_fragment', { table: '${TAPE}', section_id: 84, terms: word });
}
console.log(JSON.stringify(out));
await closePools();
`;

type Answers = Record<string, { status: number; body: unknown; total: unknown; beside?: unknown }>;

async function answers(restricted: string): Promise<Answers> {
	const child = Bun.spawn([process.execPath, '-e', DRIVER], {
		cwd: API_DIR,
		env: {
			...process.env,
			RST_REQUESTS: JSON.stringify(REQUESTS),
			RESTRICTED_TERMS: restricted,
			DB_SOCKET: readEnv('DEDALO_DIFFUSION_DB_SOCKET') ?? '',
			DB_HOST: '',
			DB_USER: readEnv('DEDALO_DIFFUSION_DB_USER') ?? '',
			DB_PASSWORD: readEnv('DEDALO_DIFFUSION_DB_PASSWORD') ?? '',
			DB_NAMES: TARGET_DATABASE,
			// One connection: what a statement leaves on it must not change the next one.
			DB_POOL_MAX: '1',
			DB_STATEMENT_TIMEOUT_MS: '0',
			MCP_ENABLED: 'false',
			MEDIA_BASE_URL: '/dedalo/media',
			AV_MEDIA_TABLE: TAPE,
			AV_TRANSCRIPTION_COLUMN: 'transcription',
			AV_VIDEO_COLUMN: 'video',
			AV_SUBTITLES_COLUMN: 'subtitles',
			AV_TABLE: INTERVIEW,
			AV_INTERVIEW_MEDIA_COLUMN: 'tapes',
			AV_INTERVIEW_SPEAKER_COLUMN: 'informant',
			AV_SPEAKER_TABLE: 'api_rst_none',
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
	return JSON.parse(line) as Answers;
}

const pool = () => getTargetPool(TARGET_DATABASE);

async function dropTables(): Promise<void> {
	for (const table of [TAPE, INTERVIEW, TERMS, LINKS, KEYLESS, WORDS])
		await pool().unsafe(`DROP TABLE IF EXISTS \`${table}\``, []);
}

/** Tape 84 in two languages (tag 7 hidden, 8 public, 9 under both); its marks nested and crossed. */
function tapeText(word: string, publicWord: string): string {
	return `[TC_00:00:00.000_TC] ${publicWord} [index-n-8]guerra [index-n-7]${word} y ${word}[/index-n-7] paz[/index-n-8] [TC_00:00:10.000_TC] [index-n-9]otra ${word}[/index-n-9] fin [TC_00:00:20.000_TC]`;
}

const marked = (word: string) => `[index-n-7]${word}[/index-n-7]`;

async function publish(word: string): Promise<void> {
	await dropTables();
	const { unsafe } = {
		unsafe: (sql: string, params: unknown[] = []) => pool().unsafe(sql, params),
	};
	await unsafe(
		`CREATE TABLE \`${TAPE}\` (section_id INT NOT NULL, lang VARCHAR(16) NOT NULL, transcription MEDIUMTEXT, note VARCHAR(255), joined TEXT, extra JSON, PRIMARY KEY (section_id, lang), FULLTEXT KEY transcription (transcription)) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
	);
	const rows: unknown[][] = [
		[84, 'lg-spa', tapeText(word, 'publica'), marked(word)],
		[84, 'lg-eng', tapeText(word, 'public'), null],
		// Public tapes that hold the words themselves: found, and scored, the same both times.
		[
			85,
			'lg-spa',
			'[TC_00:00:00.000_TC] publica zarzamora [index-n-8]visible[/index-n-8]',
			'zarzamora',
		],
		[86, 'lg-spa', '[TC_00:00:00.000_TC] publica publica trinchera', 'trinchera'],
		[87, 'lg-spa', 'nada que ver aqui', null],
		// Its own tag 7 is public, and it stands between the two hidden words in a sort.
		// The text of tape 84 joined to it, as text and as JSON, is as hidden as in tape 84.
		[
			88,
			'lg-spa',
			tapeText('vecindad', 'publica'),
			null,
			tapeText(word, 'publica'),
			JSON.stringify({ texts: [marked(word), 'visible'], [marked(word)]: 1936 }),
		],
		// A tape whose public text is a list of the very words another one hides.
		[89, 'lg-spa', JSON.stringify(Object.values(HIDDEN).map(marked)), null],
		// The hidden words weigh in the index: many more rows of the same hidden tag.
		...Array.from({ length: 12 }, (_, i) => [
			100 + i,
			'lg-spa',
			tapeText(word, 'publica'),
			i === 0 ? marked(word) : null,
		]),
	];
	for (const row of rows) {
		const [joined = null, extra = null] = row.slice(4);
		await unsafe(`INSERT INTO \`${TAPE}\` VALUES (?, ?, ?, ?, ?, ?)`, [
			...row.slice(0, 4),
			joined,
			extra,
		]);
	}
	await unsafe(
		`CREATE TABLE \`${KEYLESS}\` (id INT NOT NULL PRIMARY KEY, copy TEXT) DEFAULT CHARSET=utf8mb4`,
	);
	await unsafe(`INSERT INTO \`${KEYLESS}\` VALUES (1, ?), (2, 'zarzamora trinchera')`, [
		marked(word),
	]);
	await unsafe(
		`CREATE TABLE \`${WORDS}\` (section_id INT NOT NULL PRIMARY KEY, body TEXT, FULLTEXT KEY body (body)) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
	);
	const texts = [`alpha beta gamma ${marked(word)}`, ...WORD_TEXTS];
	for (const [i, text] of texts.entries())
		await unsafe(`INSERT INTO \`${WORDS}\` VALUES (?, ?)`, [i + 1, text]);
	await unsafe(
		`CREATE TABLE \`${INTERVIEW}\` (section_id INT NOT NULL PRIMARY KEY, tapes TEXT, tapes_text MEDIUMTEXT) DEFAULT CHARSET=utf8mb4`,
	);
	await unsafe(`INSERT INTO \`${INTERVIEW}\` VALUES (62, '["84","85"]', ?), (63, '["85"]', ?)`, [
		tapeText(word, 'publica'),
		'zarzamora trinchera',
	]);
	await unsafe(
		`CREATE TABLE \`${LINKS}\` (section_id INT NOT NULL PRIMARY KEY, word TEXT) DEFAULT CHARSET=utf8mb4`,
	);
	await unsafe(`INSERT INTO \`${LINKS}\` VALUES (1, ?), (2, ?)`, [
		JSON.stringify([`[index-n-7]${HIDDEN.one}[/index-n-7]`, HIDDEN.one]),
		JSON.stringify([`[index-n-7]${HIDDEN.two}[/index-n-7]`, HIDDEN.two]),
	]);
	await unsafe(
		`CREATE TABLE \`${TERMS}\` (term_id VARCHAR(64) NOT NULL PRIMARY KEY, term VARCHAR(255), indexation MEDIUMTEXT) DEFAULT CHARSET=utf8mb4`,
	);
	const locator = (record: number, tag: number) => ({
		section_tipo: 'test3',
		section_id: String(record),
		component_tipo: 'test36',
		tag_id: String(tag),
	});
	const hidden = [84, ...Array.from({ length: 12 }, (_, i) => 100 + i)];
	await unsafe(
		`INSERT INTO \`${TERMS}\` VALUES ('test1_1', 'reservado', ?), ('test1_2', 'publico', ?)`,
		[
			JSON.stringify(hidden.flatMap((record) => [locator(record, 7), locator(record, 9)])),
			JSON.stringify([locator(84, 8), locator(84, 9)]),
		],
	);
}

let one: Answers;
let two: Answers;
let offOne: Answers;
let offTwo: Answers;

beforeAll(async () => {
	await requireSuiteMariadb(import.meta.path, [TARGET_DATABASE]);
	if (!existsSync(join(API_DIR, 'node_modules')))
		throw new Error(
			'publication/server_api/v2 has no node_modules — install it: bun install --frozen-lockfile --cwd publication/server_api/v2',
		);
	await publish(HIDDEN.one);
	one = await answers('test1_1');
	offOne = await answers('');
	await publish(HIDDEN.two);
	two = await answers('test1_1');
	offTwo = await answers('');
}, 120_000);

afterAll(async () => {
	await dropTables();
}, 60_000);

const at = (all: Answers, word: string, request: string) => all[`${word} ${request}`];

/** The public records of WORDS a search finds. */
function found(all: Answers, q: string): number[] {
	const answer = at(all, HIDDEN.one, searchPath(q));
	expect(answer?.status, q).toBe(200);
	const ids = (answer?.body as { section_id: number }[]).map((row) => row.section_id);
	return ids.filter((id) => id !== 1).sort((a, b) => a - b);
}

describe('Publication API v2 — restricted passages on a real MariaDB', () => {
	test('two publications that differ only in the hidden words answer every request alike', () => {
		expect(Object.keys(one).length).toBe(2 * (REQUESTS.length + 3));
		for (const [request, answer] of Object.entries(one)) {
			expect(answer.status, `${request} ${JSON.stringify(answer.body)}`).toBe(200);
			expect(two[request], request).toEqual(answer);
		}
	});

	test('control: with the setting off they do not', () => {
		const told = Object.keys(offOne).filter(
			(request) => JSON.stringify(offOne[request]) !== JSON.stringify(offTwo[request]),
		);
		// Records, filters, sorts, counts, searches, fragments and tools: nearly all of them tell.
		expect(told.length).toBeGreaterThan(REQUESTS.length);
		expect(told.some((request) => request.includes('MCP count_records'))).toBe(true);
	});

	test('the hidden passage is blank; the public parts, their window and their terms are served', () => {
		const passage = (tag: number) =>
			at(
				one,
				HIDDEN.one,
				`/av-indexation-fragment?section_id=84&component_tipo=test36&tag_id=${tag}&lang=lg-spa`,
			)?.body as { transcription: string; terms: unknown; media: { tc_out: number } };
		expect(passage(7).transcription).toBe('***');
		expect(passage(8).transcription).toBe('guerra *** paz');
		expect(passage(9).transcription).toBe('***');
		expect(passage(9).terms).toEqual([{ term_id: 'test1_2', term: 'publico' }]);
		expect(passage(9).media.tc_out).toBe(20);
	});

	test('a filter finds and counts the public tapes only, whatever its operator', () => {
		const total = (request: string) => at(one, HIDDEN.one, request)?.total;
		expect(
			total(`/tables/${TAPE}/records?count=true&filter[transcription][like]=%25publica%25`),
		).toBe(3);
		expect(total(`/tables/${TAPE}/records?count=true&filter[transcription][is_not_null]=1`)).toBe(
			19,
		);
		const byOperator = REQUESTS.filter((request) =>
			/filter\[transcription\]\[(?!is_)/.test(request),
		);
		expect(byOperator.length).toBe(8);
		for (const request of byOperator)
			expect(Number(total(request)), request).toBeLessThanOrEqual(5);
	});

	test('a text joined to another record, in any column, is as hidden as in its own', () => {
		const answer = at(
			one,
			HIDDEN.one,
			`/tables/${TAPE}/records?fields=joined,extra&filter[section_id][in]=88|89`,
		);
		const body = JSON.stringify(answer?.body);
		expect(body).toContain('publica');
		expect(body).toContain('visible');
		expect(body).not.toContain(HIDDEN.one);
	});

	test('a search over a column with a hidden record finds what MariaDB finds in the others', () => {
		let hits = 0;
		for (const q of SEARCHES) {
			const expected = found(offOne, q);
			expect(found(one, q), q).toEqual(expected);
			hits += expected.length;
		}
		expect(hits).toBeGreaterThan(200);
		expect(JSON.stringify(at(one, HIDDEN.one, searchPath('alpha'))?.body)).not.toContain(
			HIDDEN.one,
		);
	});

	test('the searches that find other records than MariaDB are the known ones', () => {
		const texts = (all: Answers, q: string) => found(all, q).map((id) => WORD_TEXTS[id - 2]);
		for (const [q, { v2, mariadb }] of Object.entries(DIFFERENCES)) {
			expect(texts(one, q), q).toEqual(v2);
			expect(texts(offOne, q), q).toEqual(mariadb);
		}
	});

	test('a search finds and counts the public tapes only', () => {
		const found = at(one, HIDDEN.one, `/tables/${TAPE}/search?q=publica%20W&count=true`);
		const rows = found?.body as { section_id: number; relevance: number }[];
		expect(found?.total).toBe(4);
		expect(rows.map((row) => row.section_id).sort()).toEqual([85, 86, 88, 89]);
		expect(rows.map((row) => Number(row.relevance))).toEqual([2, 2, 1, 1]);
	});
});
