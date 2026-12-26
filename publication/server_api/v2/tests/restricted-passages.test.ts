/**
 * RESTRICTED_TERMS end to end, over the seam (tests/restricted-blanking.test.ts is the blanking of
 * one text; the SQL itself — what a filter, a sort, a search and a count may tell — is proven on a
 * real MariaDB by the root suite's publication_api_v2_restricted_native).
 *
 * THE WAYS OUT ARE ENUMERATED HERE: every route of the router and every MCP tool has an entry — a
 * request that must answer without the hidden words, or the reason it carries no published text.
 * A route or a tool added without one is red.
 */
import {
	afterAll,
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	setSystemTime,
	test,
} from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { handler } from '../src/app';
import { avSchema, dbNames } from '../src/config';
import { __setTestDbExecute } from '../src/db/pool';
import type { DbRow } from '../src/db/types';
import { handleToolCall, tools } from '../src/mcp/tools';
import { __setTestRestrictedTerms, invalidateRestrictedPassages } from '../src/restricted/passages';
import { resetWithheldScans, stopWithheldScans } from '../src/restricted/withheld';
import { withRequestDeadline } from '../src/security/request-deadline';
import { invalidateSchemaCache } from '../src/services/schema.service';
import { VALID_OPERATORS } from '../src/utils/query-params';

const DB = dbNames[0] as string;
const SECRET = 'zarzamora';
const { mediaTable: TAPE, table: INTERVIEW, transcriptionColumn: TEXT } = avSchema;

/** Tag 7 is restricted (test1_1), tag 8 public (test1_2), tag 9 under both. */
const PUBLISHED = `[TC_00:00:00.000_TC] pública guerra [index-n-7]la ${SECRET}[/index-n-7] y [index-n-8]paz[/index-n-8] y [index-n-9]otra ${SECRET}[/index-n-9][TC_00:00:30.000_TC] fin`;

const locator = (
	section_id: string | number,
	tag_id: string | number | undefined,
	section_tipo = 'test65',
) => ({
	type: 'test96',
	section_id,
	section_tipo,
	component_tipo: 'test36',
	tag_id,
});

interface Table {
	columns: string[];
	rows: DbRow[];
}
let tables: Record<string, Table>;
let statements: { sql: string; params: unknown[]; limitMs: number | null }[] = [];
/** A statement matching it fails, as a dropped connection does. */
let failing: RegExp | null = null;
/** What the scan for the withheld records of a column answers. */
let scanned: DbRow[] = [];
/** While set, a scan answers when it resolves; `scans` are the scans sent, with their time limit. */
let held: Promise<void> | null = null;
let scans: { sql: string; params: unknown[]; limitMs: number | null }[] = [];
let scansRunning = 0;
let mostScansRunning = 0;

/** The scan of a table marks every text column of each record in `scanned` as withheld. */
async function scanAnswer(sql: string): Promise<DbRow[]> {
	const rows = scanned;
	mostScansRunning = Math.max(mostScansRunning, ++scansRunning);
	await held;
	scansRunning--;
	const flags = Object.fromEntries(
		[...sql.matchAll(/ AS `?(w\d+)`?/g)].map((name) => [name[1], 1]),
	);
	return rows.map((row) => ({ ...row, ...flags }));
}

function situation(): Record<string, Table> {
	return {
		[TAPE]: {
			columns: ['section_id', 'lang', TEXT, 'title'],
			rows: ['lg-eng', 'lg-spa'].map((lang) => ({
				section_id: 84,
				lang,
				[TEXT]: PUBLISHED,
				title: 'cinta',
			})),
		},
		[INTERVIEW]: {
			columns: ['section_id', avSchema.interviewMediaColumn, 'tapes_text'],
			rows: [{ section_id: 62, [avSchema.interviewMediaColumn]: '["84"]', tapes_text: PUBLISHED }],
		},
		test_terms: {
			columns: ['term_id', 'term', 'indexation'],
			rows: [
				{
					term_id: 'test1_1',
					term: 'reservado',
					indexation: JSON.stringify([locator('84', '7'), locator(84, 9), locator('85', '')]),
				},
				{ term_id: 'test1_2', term: 'público', indexation: JSON.stringify([locator('84', '8')]) },
			],
		},
		publication_schema: {
			columns: ['id', 'data'],
			rows: [{ id: 1, data: JSON.stringify({ dd_relations: { test65: TAPE } }) }],
		},
	};
}

function schemaAnswer(sql: string, params: unknown[]): DbRow[] {
	if (sql.includes('AS found')) {
		return Object.entries(tables).map(([TABLE_NAME, { columns }]) => ({
			TABLE_NAME,
			found: columns.filter((name) => params.includes(name)).length,
		}));
	}
	if (sql.includes('INDEX_TYPE')) return [{ INDEX_NAME: TEXT, COLUMN_NAME: TEXT }];
	if (sql.includes('STATISTICS')) return [];
	const listed = Object.entries(tables).filter(
		([name]) => params.length === 0 || name === params[0],
	);
	return listed.flatMap(([TABLE_NAME, { columns }]): DbRow[] =>
		sql.includes('TABLE_ROWS')
			? [{ TABLE_NAME, TABLE_ROWS: 1 }]
			: columns.map((COLUMN_NAME) => ({ TABLE_NAME, COLUMN_NAME, DATA_TYPE: 'text' })),
	);
}

async function seam(
	_db: string,
	sql: string,
	params: unknown[],
	limitMs: number | null,
): Promise<DbRow[]> {
	const isScan = sql.includes('REGEXP') && !sql.includes('CASE WHEN');
	(isScan ? scans : statements).push({ sql, params, limitMs });
	if (failing?.test(sql)) throw new Error('connection lost');
	if (sql.includes('INFORMATION_SCHEMA')) return schemaAnswer(sql, params);
	if (isScan) return scanAnswer(sql);
	if (sql.includes('COUNT(*)')) return [{ total: 1 }];
	const { columns, rows } = tables[/FROM `?(\w+)`?/.exec(sql)?.[1] ?? ''] ?? {
		columns: [],
		rows: [],
	};
	if (sql.includes('JSON_TABLE')) return [];
	if (sql.includes('term_id IN')) return rows.filter((row) => params.includes(row.term_id));
	// The columns the statement projects, as a database answers them.
	const head = sql.slice(0, sql.indexOf('FROM'));
	const read = columns.filter((name) => new RegExp(`\\b${name}\\b`).test(head));
	return rows.map((row) => ({
		...Object.fromEntries(read.map((name) => [name, row[name]])),
		...(head.includes('`relevance`') ? { relevance: 1 } : {}),
	}));
}

const settle = () => {
	invalidateSchemaCache();
	invalidateRestrictedPassages();
	resetWithheldScans();
	setSystemTime();
	statements = [];
	scans = [];
	held = null;
	mostScansRunning = 0;
	failing = null;
	scanned = [{ section_id: 84 }];
};
beforeAll(() => __setTestDbExecute(seam));
beforeEach(() => {
	tables = situation();
	__setTestRestrictedTerms(['test1_1']);
	settle();
});
afterEach(settle);
afterAll(() => {
	__setTestDbExecute(null);
	__setTestRestrictedTerms(null);
});

let ipSeq = 0;
/** Each request from its own address: the rate limit is one per process, shared with every test file. */
const get = (path: string, init?: RequestInit) => {
	const headers = new Headers(init?.headers);
	headers.set('x-forwarded-for', `198.18.91.${++ipSeq}`);
	return handler(new Request(`http://localhost${path}`, { ...init, headers }));
};
const bodyOf = async (path: string, init?: RequestInit) => {
	const response = await get(path, init);
	expect(response.status, path).toBe(200);
	return response.text();
};
const records = `/${DB}/tables/${TAPE}/records`;
const post = (queries: unknown[]) => ({
	method: 'POST',
	headers: { 'content-type': 'application/json' },
	body: JSON.stringify({ queries }),
});

/** Every route: requests that serve published text (and must serve the public part), or why it has none. */
const ROUTES: Record<string, string | [string, RequestInit?][]> = {
	'GET /': 'the index of the API',
	'GET /databases': 'database names',
	'GET /health': 'the state of the service',
	'GET /docs': 'the documentation',
	'GET /docs/swagger': 'the documentation',
	'GET /docs/scalar': 'the documentation',
	'GET /openapi.yaml': 'the documentation',
	'GET /favicon.ico': 'empty',
	'GET /:db/tables': 'table names and row estimates',
	'GET /:db/tables/:table': 'column names, types and a row count',
	'GET /:db/tables/:table/records': [
		[records],
		[`${records}?fields=${TEXT}`],
		[`${records}?count=true&sort=${TEXT}`],
		[`/${DB}/tables/${INTERVIEW}/records`],
		[
			`/${DB}/tables/${INTERVIEW}/records?fields=${avSchema.interviewMediaColumn}&resolve_relations=${encodeURIComponent(JSON.stringify({ [avSchema.interviewMediaColumn]: TAPE }))}`,
		],
	],
	'GET /:db/tables/:table/records/:id': [[`${records}/84`], [`${records}/84?fields=${TEXT}`]],
	'GET /:db/tables/:table/records/:id/fragments': [
		[`${records}/84/fragments?terms=guerra&max_characters=2000`],
		[
			`/${DB}/tables/${INTERVIEW}/records/62/fragments?terms=guerra&column=tapes_text&max_characters=2000`,
		],
	],
	'GET /:db/tables/:table/records/:id/av-fragments': [
		[`${records}/84/av-fragments?terms=guerra&max_characters=2000`],
		[`/${DB}/tables/${INTERVIEW}/records/62/av-fragments?terms=guerra&max_characters=2000`],
	],
	'GET /:db/tables/:table/search': [[`/${DB}/tables/${TAPE}/search?q=guerra&count=true`]],
	'GET /:db/av-indexation-fragment': [
		[`/${DB}/av-indexation-fragment?section_id=84&tc_in=0&tc_out=20`],
		[`/${DB}/av-indexation-fragment?section_id=84`],
	],
	'POST /batch': [['/batch', post([{ id: 'a', path: `${records}/84` }])]],
};

/** Every MCP tool, the same way. */
const TOOLS: Record<string, string | Record<string, unknown>[]> = {
	list_databases: 'database names',
	get_schema: 'table and column names, types and row counts',
	count_records: 'a number, over the guarded conditions (below, and the root native gate)',
	search_records: [{ table: TAPE }, { table: TAPE, fields: TEXT }],
	get_record: [{ table: TAPE, section_id: 84 }],
	fulltext_search: [{ table: TAPE, q: 'guerra' }],
	get_text_fragment: [{ table: TAPE, section_id: 84, terms: 'guerra', max_characters: 2000 }],
	get_av_fragment: [{ section_id: 62, terms: 'guerra', max_characters: 2000 }],
	get_av_indexation_fragment: [{ section_id: 84 }],
};

describe('every way out serves the blanked text', () => {
	test('the routes are exactly the enumerated ones', () => {
		const router = readFileSync(join(import.meta.dir, '../src/router.ts'), 'utf8');
		const found = [...router.matchAll(/^register\('(\w+)', '([^']+)'/gm)].map(
			(m) => `${m[1]} ${m[2]}`,
		);
		expect(found.sort()).toEqual(Object.keys(ROUTES).sort());
	});

	test('the MCP tools are exactly the enumerated ones', () => {
		expect(tools.map(({ name }) => name).sort()).toEqual(Object.keys(TOOLS).sort());
	});

	for (const [route, requests] of Object.entries(ROUTES)) {
		if (typeof requests === 'string') continue;
		for (const [path, init] of requests) {
			test(`${route}: ${path}`, async () => {
				const body = await bodyOf(path, init);
				expect(body).toContain('guerra');
				expect(body).not.toContain(SECRET);
			});
		}
	}

	for (const [name, calls] of Object.entries(TOOLS)) {
		if (typeof calls === 'string') continue;
		for (const args of calls) {
			test(`MCP ${name} ${JSON.stringify(args)}`, async () => {
				const result = await handleToolCall(name, { db: DB, ...args });
				expect(result.isError ?? false).toBe(false);
				const text = JSON.stringify(result);
				expect(text).toContain('guerra');
				expect(text).not.toContain(SECRET);
			});
		}
	}

	test('control: with the setting off the same requests serve it', async () => {
		__setTestRestrictedTerms([]);
		expect(await bodyOf(`${records}/84`)).toContain(SECRET);
		expect(statements.some(({ sql }) => sql.includes('AS found') || sql.includes('REGEXP'))).toBe(
			false,
		);
	});
});

describe('one passage', () => {
	const passage = async (tag: number) =>
		JSON.parse(
			await bodyOf(
				`/${DB}/av-indexation-fragment?section_id=84&component_tipo=test36&tag_id=${tag}`,
			),
		).data;

	test('a restricted one is served blank with its window; a public one as it is', async () => {
		expect((await passage(7)).transcription).toBe('***');
		expect((await passage(7)).media.tc_out).toBe(30);
		expect((await passage(8)).transcription).toBe('paz');
	});

	test('one under a public term too is blank, and the restricted term is not named', async () => {
		expect((await passage(9)).transcription).toBe('***');
		const terms = statements.find(({ sql }) => sql.includes('JSON_TABLE'));
		expect(terms?.sql).toContain('t.term_id NOT IN (?)');
		expect(terms?.params.at(-1)).toBe('test1_1');
	});

	test('a hidden word is not found by the fragment endpoints: the same answer as an absent one', async () => {
		for (const door of ['fragments', 'av-fragments']) {
			// The answer's links repeat the word the caller sent: `data` is what the text says.
			expect(JSON.parse(await bodyOf(`${records}/84/${door}?terms=${SECRET}`)).data).toEqual([]);
		}
	});
});

describe('whose passage it is', () => {
	test('another record of the same table keeps its own passage 7', async () => {
		tables[TAPE]?.rows.push({
			section_id: 85,
			lang: 'lg-spa',
			[TEXT]: 'x [index-n-7]visible[/index-n-7]',
			title: '',
		});
		expect(await bodyOf(records)).toContain('visible');
	});

	test('a projection without section_id is judged by record all the same, and does not gain it', async () => {
		tables[TAPE]?.rows.push({
			section_id: 85,
			lang: 'lg-spa',
			[TEXT]: 'x [index-n-7]visible[/index-n-7]',
			title: '',
		});
		const body = await bodyOf(`${records}?fields=${TEXT}`);
		expect(body).toContain('visible');
		expect(body).not.toContain('section_id');
	});

	test('a table that carries the text of other records: every restricted tag number is blanked', async () => {
		const interview = tables[INTERVIEW] as Table;
		interview.rows = [
			{
				section_id: 7,
				tapes_text: `a [index-n-7]${SECRET}[/index-n-7] [index-n-8]paz[/index-n-8]`,
			},
		];
		const body = await bodyOf(`/${DB}/tables/${INTERVIEW}/records`);
		expect(body).not.toContain(SECRET);
		expect(body).toContain('paz');
	});
});

describe('a text is judged by its record only in the transcription column of the audiovisual table', () => {
	/** A passage of the interview itself is restricted too, so the publication declares both tables. */
	const bothTables = () => {
		(tables.test_terms as Table).rows[0] = {
			term_id: 'test1_1',
			term: 'reservado',
			indexation: JSON.stringify([locator('84', '7'), locator('5', '3', 'test70')]),
		};
		(tables.publication_schema as Table).rows = [
			{ id: 1, data: JSON.stringify({ dd_relations: { test65: TAPE, test70: INTERVIEW } }) },
		];
	};

	test('an interview that carries the text of a tape', async () => {
		bothTables();
		for (const path of [
			`/${DB}/tables/${INTERVIEW}/records`,
			`/${DB}/tables/${INTERVIEW}/records/62`,
		]) {
			const body = await bodyOf(path);
			expect(body).not.toContain(`la ${SECRET}`);
			expect(body).toContain('paz');
		}
	});

	test('an audiovisual record that carries the text of another in any other column', async () => {
		bothTables();
		(tables[TAPE] as Table).rows = [
			{ section_id: 90, lang: 'lg-spa', [TEXT]: 'x', title: PUBLISHED },
		];
		expect(await bodyOf(records)).not.toContain(`la ${SECRET}`);
	});

	test('and no question about those columns is answered either', async () => {
		bothTables();
		await bodyOf(`${records}?filter[title][like]=x&sort=title`);
		// By its record in the transcription column, by any record in the other.
		expect(scans[0]?.sql).toMatch(new RegExp(`IN \\(84\\) AND COALESCE\\(.${TEXT}. REGEXP`));
		expect(scans[0]?.sql).toMatch(/[^D] ?\(?COALESCE\(`title` REGEXP '[^']*0\*\(7\|3\)/);
	});
});

describe('a JSON column, which the driver answers parsed', () => {
	const served = async (value: unknown) => {
		(tables[TAPE] as Table).rows = [
			{ section_id: 84, lang: 'lg-spa', [TEXT]: value, title: 'cinta' },
		];
		return bodyOf(records);
	};

	test('is blanked at every depth, names included', async () => {
		const body = await served({
			a: [`x [index-n-7]${SECRET}[/index-n-7] guerra`, 3, null, true],
			[`[index-n-7]${SECRET}[/index-n-7]`]: { b: [[`[index-n-7]${SECRET}[/index-n-7]`]] },
		});
		expect(body).not.toContain(SECRET);
		expect(body).toContain('guerra');
	});

	test('a passage that starts in one string and ends in another takes the whole cell', async () => {
		for (const value of [
			['x [index-n-7]', SECRET, 'y [/index-n-7]', 1936],
			{ a: 'x [index-n-7]', [SECRET]: 1936, c: '[/index-n-7]' },
			['x [index-', `n-7]${SECRET}[/index-n-7]`],
		]) {
			const body = await served(value);
			expect(body).not.toContain(SECRET);
			expect(body).not.toContain('1936');
		}
	});

	test('a cell without a restricted passage is the one stored', async () => {
		expect(await served({ a: ['[index-n-8]paz[/index-n-8]', 1936] })).toContain(
			'{"a":["[index-n-8]paz[/index-n-8]",1936]}',
		);
	});
});

describe('the passages cannot be told: everything indexed is blanked, or nothing is served', () => {
	const indexation = (value: unknown) => {
		(tables.test_terms as Table).rows[0] = { term_id: 'test1_1', term: 'x', indexation: value };
	};

	test('a term no thesaurus publishes', async () => {
		__setTestRestrictedTerms(['test1_1', 'test1_404']);
		const body = await bodyOf(`${records}/84`);
		expect(body).not.toContain('paz');
		expect(body).toContain('guerra');
	});

	for (const bad of [
		'[{"section_id":"84"',
		'{"tag_id":7}',
		'[7]',
		JSON.stringify([locator('x', 7)]),
		JSON.stringify([locator(84, '7a')]),
	]) {
		test(`an indexation that does not parse: ${bad.slice(0, 40)}`, async () => {
			indexation(bad);
			const body = await bodyOf(`${records}/84`);
			expect(body).not.toContain(SECRET);
			expect(body).not.toContain('paz');
		});
	}

	test('an empty indexation restricts nothing', async () => {
		indexation(null);
		expect(await bodyOf(`${records}/84`)).toContain(SECRET);
	});

	for (const [name, read] of [
		['the schema', /AS found/],
		['the terms', /term_id IN/],
	] as const) {
		test(`a failed read of ${name}: no answer, and the next request reads again`, async () => {
			failing = read;
			const refused = await get(`${records}/84`);
			expect(refused.status).toBeGreaterThanOrEqual(500);
			expect(await refused.text()).not.toContain(SECRET);
			failing = null;
			expect(await bodyOf(`${records}/84`)).not.toContain(SECRET);
		});
	}
});

describe('a question about a hidden text gets no answer', () => {
	const asked = async (path: string) => {
		statements = [];
		await bodyOf(path);
		return statements.map(({ sql }) => sql).filter((sql) => sql.includes(`FROM \`${TAPE}\``));
	};
	/** The records withheld: named by their key, in a CASE, so neither a text nor an index of it is read for them. */
	const guard = 'CASE WHEN COALESCE(`section_id` IN (84), TRUE) THEN FALSE ELSE';

	test('a filter, a search, a sort and their counts leave the record out by its key', async () => {
		const filters = [...VALID_OPERATORS]
			.filter((operator) => !operator.startsWith('is_'))
			.map((operator) => `${records}?filter[${TEXT}][${operator}]=${SECRET}&count=true`);
		expect(filters.length).toBeGreaterThan(8);
		for (const path of [...filters, `/${DB}/tables/${TAPE}/search?q=${SECRET}&count=true`]) {
			const sent = await asked(path);
			// The page, its probe under the seam, and the count.
			expect(sent.length, path).toBeGreaterThanOrEqual(2);
			for (const sql of sent) expect(sql, path).toContain(guard);
		}
		const [sorted] = await asked(`${records}?sort=-${TEXT}`);
		expect(sorted).toContain(
			`CASE WHEN COALESCE(\`${TAPE}\`.\`section_id\` IN (84), TRUE) THEN NULL ELSE`,
		);
	});

	test('no statement that carries the word reads a mark: what it costs says nothing', async () => {
		await bodyOf(`${records}?filter[title][like]=${SECRET}&count=true`);
		await bodyOf(
			`/${DB}/tables/${INTERVIEW}/records?filter[tapes_text][like]=${SECRET}&count=true`,
		);
		const withWord = statements.filter(({ params }) => params.includes(SECRET));
		expect(withWord.length).toBeGreaterThan(3);
		for (const { sql } of withWord) expect(sql).not.toContain('REGEXP');
		expect(scans.length).toBeGreaterThan(0);
		for (const { params } of scans) expect(params).toEqual([]);
	});

	test('too many to list, or a table without the key: the whole column answers nothing', async () => {
		scanned = Array.from({ length: 20_001 }, (_, i) => ({ section_id: i + 1 }));
		const [many] = await asked(`${records}?filter[title][like]=x`);
		expect(many).toContain('CASE WHEN TRUE THEN FALSE ELSE');
		tables.keyless = { columns: ['id', 'title'], rows: [{ id: 1, title: PUBLISHED }] };
		statements = [];
		await bodyOf(`/${DB}/tables/keyless/records?filter[title][like]=x`);
		expect(statements.some(({ sql }) => sql.includes('CASE WHEN TRUE THEN FALSE ELSE'))).toBe(true);
	});

	test('a resolve target matches no hidden cell, and its tally repeats none', async () => {
		const interview = tables[INTERVIEW] as Table;
		interview.rows = [{ section_id: 62, tapes_text: '["cinta"]' }];
		await bodyOf(
			`/${DB}/tables/${INTERVIEW}/records?resolve_relations=${encodeURIComponent(JSON.stringify({ tapes_text: `${TAPE}.${TEXT}` }))}`,
		);
		const matching = statements.filter(({ sql }) => sql.includes(`\`${TEXT}\` IN (`));
		expect(matching.length).toBeGreaterThan(0);
		for (const { sql } of matching) expect(sql).toContain(guard);
	});

	/** The condition of a search on the guarded column, each MATCH as the word it asks for. */
	const searched = async (q: string) => {
		const [, count] = [
			await asked(`/${DB}/tables/${TAPE}/search?q=${encodeURIComponent(q)}&count=true`),
			statements.find(({ sql }) => sql.includes('COUNT(*)') && sql.includes(TAPE)),
		];
		const condition = /WHERE ([\s\S]*)/.exec(count?.sql ?? '')?.[1]?.trim() ?? '';
		// What comes first is the record, whatever the search says.
		expect(condition).toStartWith(guard);
		const params = [...(count?.params ?? [])];
		const operands: string[] = [];
		const read = condition.replace(
			/MATCH\(`\w+`\) AGAINST\(\? IN BOOLEAN MODE\)|\?/g,
			(operand) => {
				const param = String(params.shift());
				// One word an operand: a second one is read, or not, by what the index has of the first.
				if (operand === '?') return '~';
				expect(param).toMatch(/^ *[\p{L}\p{M}\p{N}_]+\*?$/u);
				operands.push(param);
				return param.trimStart();
			},
		);
		expect(params).toEqual([]);
		// No two alike, whatever the words: MariaDB would make one lookup of both, for good.
		const spaces = operands.map((operand) => operand.length - operand.trimStart().length);
		expect(new Set(spaces).size, JSON.stringify(operands)).toBe(operands.length);
		return read.slice(guard.length, -' END'.length).trim();
	};

	test('a search is one lookup a word, joined outside the index', async () => {
		const cases: [string, string][] = [
			['guerra', 'guerra'],
			['guerra paz', '(guerra OR paz)'],
			['+guerra +paz civil', '(guerra AND paz)'],
			['+guerra -paz', '(guerra AND NOT paz)'],
			['-paz', 'FALSE'],
			['+guerr* +(paz civil)', '(guerr* AND (paz OR civil))'],
			['guerra -(+paz +civil)', '(guerra AND NOT (paz AND civil))'],
			['+(guerra -paz) + civil', '((guerra AND NOT paz) AND civil)'],
			["+l'avi", 'avi'],
			['+pan,vino', '(pan AND vino)'],
			['guerra-paz', '(guerra AND NOT paz)'],
			['+paz +paz', '(paz AND paz)'],
			['paz (+paz -paz) "paz"', `(paz OR (paz AND NOT paz) OR (paz AND \`${TEXT}\` REGEXP ~))`],
		];
		for (const [q, read] of cases) expect(await searched(q), q).toBe(read);
	});

	test('two searches of one form are one statement: the words are in its parameters only', async () => {
		const countOf = async (q: string) => {
			await asked(`/${DB}/tables/${TAPE}/search?q=${encodeURIComponent(q)}&count=true`);
			return statements.find(({ sql }) => sql.includes('COUNT(*)') && sql.includes('MATCH('))?.sql;
		};
		const repeated = await countOf('+paz +paz');
		expect(repeated).toBeDefined();
		expect(await countOf('+guerra +civil')).toBe(repeated);
	});

	test('a phrase is a lookup of one word, then the phrase in the texts left', async () => {
		const phrase = `(guerra AND \`${TEXT}\` REGEXP ~)`;
		expect(await searched('"la guerra civil"')).toBe(phrase);
		expect(await searched('+paz -"la guerra"')).toBe(
			`(paz AND NOT (guerra AND \`${TEXT}\` REGEXP ~))`,
		);
	});

	test('what cannot be asked that way is refused, never answered otherwise', async () => {
		const refused = [
			'>guerra',
			'~guerra paz',
			'<guerra',
			'"la guerra" @5',
			'""',
			'()',
			'+',
			'*paz',
		];
		for (const q of [...refused, '++guerra', '-pan,vino guerra', '+& guerra']) {
			const response = await get(`/${DB}/tables/${TAPE}/search?q=${encodeURIComponent(q)}`);
			expect(response.status, q).toBe(400);
		}
		__setTestRestrictedTerms([]);
		statements = [];
		await bodyOf(`/${DB}/tables/${TAPE}/search?q=${encodeURIComponent('~guerra "la paz" @5')}`);
		expect(statements.some(({ params }) => params.includes('~guerra "la paz" @5'))).toBe(true);
	});

	test('the index score is never read: it would weigh a word by the hidden passages that hold it', async () => {
		const [search] = await asked(`/${DB}/tables/${TAPE}/search?q=guerra`);
		expect(search?.match(/MATCH\(/g)).toHaveLength(1);
	});

	test('the answer does not say how long it took; with the setting off it does', async () => {
		expect((await get(records)).headers.has('x-response-time')).toBe(false);
		__setTestRestrictedTerms([]);
		expect((await get(records)).headers.get('x-response-time')).toMatch(/ms$/);
	});
});

describe('the scan for the withheld records', () => {
	const question = `${records}?filter[title][like]=x`;
	/** Asked by a client that waits no longer than `ms`. */
	const ask = (path = question, ms = 60) =>
		withRequestDeadline(Date.now() + ms, () => get(path)).then((response) => response);
	const hold = () => {
		const { promise, resolve } = Promise.withResolvers<void>();
		held = promise;
		return async () => {
			held = null;
			resolve();
			await Bun.sleep(5);
		};
	};
	const later = (seconds: number) => setSystemTime(new Date(Date.now() + seconds * 1000));

	test('outlives the request that began it, under a limit of its own', async () => {
		const release = hold();
		const refused = await ask();
		expect(refused.status).toBe(503);
		expect(Number(refused.headers.get('retry-after'))).toBeGreaterThan(0);
		expect(((await refused.json()) as { type: string }).type).toEndWith(
			'/restricted-records-not-ready',
		);
		await release();
		expect((await ask()).status).toBe(200);
		expect(scans).toHaveLength(1);
		expect(scans[0]?.limitMs).toBeGreaterThanOrEqual(300_000);
	});

	test('reads a table once for all its columns, whoever asks', async () => {
		await Promise.all(
			['a', 'b', 'c'].map((word) => bodyOf(`${records}?filter[title][like]=${word}`)),
		);
		await bodyOf(`${records}?filter[${TEXT}][like]=x`);
		expect(scans).toHaveLength(1);
	});

	test('runs one at a time in a database', async () => {
		const release = hold();
		const both = [ask(), ask(`/${DB}/tables/${INTERVIEW}/records?filter[tapes_text][like]=x`)];
		await Promise.all(both);
		await release();
		await Bun.sleep(5);
		expect(scans).toHaveLength(2);
		expect(mostScansRunning).toBe(1);
	});

	test('of the same passages: the last list answers while the next is read', async () => {
		await bodyOf(question);
		later(31);
		scanned = [{ section_id: 85 }];
		const release = hold();
		statements = [];
		expect((await ask()).status).toBe(200);
		expect(statements.some(({ sql }) => sql.includes('IN (84)'))).toBe(true);
		await release();
		statements = [];
		expect((await ask()).status).toBe(200);
		expect(statements.some(({ sql }) => sql.includes('IN (85)'))).toBe(true);
		expect(scans).toHaveLength(2);
	});

	test('a transcription with a restricted passage is withheld from its publication on', async () => {
		scanned = [];
		await bodyOf(`${records}?filter[${TEXT}][like]=x`);
		const about = (column: string) =>
			statements.filter(({ sql }) => sql.includes(`\`${column}\` LIKE`)).map(({ sql }) => sql);
		expect(about(TEXT).length).toBeGreaterThan(0);
		for (const sql of about(TEXT)) expect(sql).toContain('IN (84), TRUE) THEN FALSE');
		// Any other column does not say whose text it is: there the list is all that is known.
		await bodyOf(question);
		expect(about('title').length).toBeGreaterThan(0);
		for (const sql of about('title')) expect(sql).not.toContain('CASE WHEN');
	});

	test('transcriptions without a record number to name them by: that column answers nothing', async () => {
		scanned = [{ section_id: null }];
		await bodyOf(`${records}?filter[${TEXT}][like]=x`);
		expect(statements.some(({ sql }) => sql.includes('CASE WHEN TRUE THEN FALSE'))).toBe(true);
	});

	test('a term with too many transcriptions to list: that column answers nothing', async () => {
		scanned = [];
		(tables.test_terms as Table).rows[0] = {
			term_id: 'test1_1',
			indexation: JSON.stringify(Array.from({ length: 20_001 }, (_, i) => locator(i + 1, 7))),
		};
		await bodyOf(`${records}?filter[${TEXT}][like]=x`);
		expect(statements.some(({ sql }) => sql.includes('CASE WHEN TRUE THEN FALSE'))).toBe(true);
	});

	test('of other passages: the last list is not used', async () => {
		await bodyOf(question);
		later(31);
		(tables.test_terms as Table).rows[0] = {
			term_id: 'test1_1',
			indexation: JSON.stringify([locator('84', '8')]),
		};
		const release = hold();
		expect((await ask()).status).toBe(503);
		await release();
		expect((await ask()).status).toBe(200);
		expect(scans).toHaveLength(2);
	});

	test('a list nobody renewed for long is not used', async () => {
		await bodyOf(question);
		later(3600);
		const release = hold();
		expect((await ask()).status).toBe(503);
		await release();
	});

	test('that fails: no answer, and none tried again for 30 seconds', async () => {
		failing = /REGEXP/;
		expect((await ask()).status).toBe(503);
		failing = null;
		expect((await ask()).status).toBe(503);
		expect(scans).toHaveLength(1);
		later(31);
		expect((await ask()).status).toBe(200);
	});

	test('that never gets an answer is dropped: the next one of the database runs', async () => {
		__setTestDbExecute(seam, { scanWaitMs: 30 });
		const release = hold();
		const [first, second] = await Promise.all([
			ask(question, 2000),
			ask(`/${DB}/tables/${INTERVIEW}/records?filter[tapes_text][like]=x`, 2000),
		]);
		expect([first.status, second.status]).toEqual([503, 503]);
		expect(scans).toHaveLength(2);
		await release();
		later(31);
		expect((await ask()).status).toBe(200);
		__setTestDbExecute(seam);
	});

	test('a stopped process begins none', async () => {
		stopWithheldScans();
		expect((await ask()).status).toBe(503);
		expect(scans).toHaveLength(0);
	});

	test('a question about the key, or with the setting off, needs none', async () => {
		await bodyOf(`${records}?filter[section_id]=84&sort=lang`);
		__setTestRestrictedTerms([]);
		await bodyOf(question);
		expect(scans).toHaveLength(0);
	});
});

test('a cached answer from before the restriction is not confirmed by its ETag', async () => {
	__setTestRestrictedTerms([]);
	const etag = (await get(`${records}/84`)).headers.get('etag') as string;
	const headers = { 'if-none-match': etag };
	expect((await get(`${records}/84`, { headers })).status).toBe(304);
	__setTestRestrictedTerms(['test1_1']);
	expect((await get(`${records}/84`, { headers })).status).toBe(200);
});
