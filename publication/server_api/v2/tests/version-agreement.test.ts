/**
 * W7 review #18 — the API's version is ONE number. It is reported in three places a client
 * reads (the discovery index, /health and the MCP handshake: src/constants.ts API_VERSION),
 * shipped in package.json, and published as the OpenAPI document's info.version (and its
 * examples of the discovery and health answers). A wire change bumped none of them once
 * (2.1.0 kept after meta.response_time_ms was removed and 413/405 added); this gate keeps
 * them one value, so a bump in one place is a bump everywhere or red.
 */

import { describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import * as constants from '../src/constants';
import { API_VERSION } from '../src/constants';
import * as errors from '../src/errors';
import { withTiming } from '../src/middleware/timing';
import { listRecordsQuerySchema } from '../src/validators';

const ROOT = join(import.meta.dir, '..');
const read = (path: string) => readFileSync(join(ROOT, path), 'utf8');

describe('the API version is one value', () => {
	test('API_VERSION is a semantic version', () => {
		expect(API_VERSION).toMatch(/^\d+\.\d+\.\d+$/);
	});

	test('package.json ships the same version', () => {
		expect((JSON.parse(read('package.json')) as { version: string }).version).toBe(API_VERSION);
	});

	test('every version the OpenAPI document states is the same version', () => {
		const stated = [
			...read('src/docs/openapi.yaml').matchAll(/^\s+version:\s*['"]?([0-9][^'"\s]*)/gm),
		].map((match) => match[1]);
		// info.version plus the discovery and /health examples.
		expect(stated.length).toBeGreaterThanOrEqual(3);
		expect([...new Set(stated)]).toEqual([API_VERSION]);
	});
});

const REPO = join(ROOT, '../../..');
const MANUAL = 'docs/diffusion/publication_api/v2';
const manualPages = (): { page: string; text: string }[] =>
	readdirSync(join(REPO, MANUAL))
		.filter((name) => name.endsWith('.md'))
		.map((page) => ({ page, text: readFileSync(join(REPO, MANUAL, page), 'utf8') }));
const manual = (page: string): string => readFileSync(join(REPO, MANUAL, page), 'utf8');
/** Every page a reader sets the service up or calls it from. */
const allPages = () => [...manualPages(), { page: 'README.md', text: read('README.md') }];
const oneLine = (text: string): string => text.replace(/\s+/g, ' ');

describe('every cap the code exports is published (RDA-419)', () => {
	/** Caps no request can meet: each with the reason a reader is not told of it. */
	const INTERNAL: Record<string, string> = {
		MAX_SERVER_CONDITIONS: 'the predicates the server adds to its own statement',
	};
	/** How the manual writes a value that is not printed as the bare number. */
	const WRITTEN: Record<string, string> = {
		MAX_RESULT_BYTES_PER_REQUEST: `~${constants.MAX_RESULT_BYTES_PER_REQUEST / 1024 / 1024} MB`,
	};
	const caps = Object.entries(constants).filter(
		(entry): entry is [string, number] =>
			/^(MAX|MIN)_|_TIMEOUT_MS$/.test(entry[0]) && typeof entry[1] === 'number',
	);

	test('the census sees the caps', () => {
		expect(caps.length).toBeGreaterThanOrEqual(25);
		for (const name of Object.keys(INTERNAL)) expect(caps.map(([cap]) => cap)).toContain(name);
	});

	test.each(caps.filter(([name]) => !(name in INTERNAL)))(
		'%s has its value in a row of security.md',
		(name, value) => {
			const rows = manual('security.md')
				.split('\n')
				.filter((line) => line.startsWith('|') && line.includes(`\`${name}\``));
			expect(rows).toHaveLength(1);
			const written = WRITTEN[name] ?? String(value);
			expect(new RegExp(`(?<![0-9])${written}(?![0-9])`).test(rows[0] ?? '')).toBe(true);
		},
	);

	test('the caps a request is refused for are in the OpenAPI document and querying.md', () => {
		const spec = oneLine(read('src/docs/openapi.yaml'));
		const c = constants;
		for (const sentence of [
			`At most ${c.MAX_FILTERS} filters, ${c.MAX_IN_VALUES} values in one \`in\`/\`not_in\` list, ${c.MAX_FILTER_VALUE_LENGTH} characters in one value, ${c.MAX_LIKE_LENGTH} characters and ${c.MAX_LIKE_WILDCARDS} wildcards`,
			`At most ${c.MAX_SORT_CLAUSES} fields`,
			`At most ${c.MAX_FULLTEXT_TERMS} words, ${c.MAX_FULLTEXT_WILDCARDS} \`*\` (each after ${c.MIN_FULLTEXT_PREFIX_LENGTH} characters or more) and ${c.MAX_FULLTEXT_PAREN_DEPTH} levels of parentheses`,
			`At most ${c.MAX_SCAN_LENGTH} characters of one text and ${c.MAX_REQUEST_SCAN_CHARS} in one request`,
			`At most ${c.MAX_RESOLVE_KEYS} columns`,
			`does not answer within ${c.HEALTH_PROBE_TIMEOUT_MS / 1000} seconds`,
		])
			expect(spec).toContain(sentence);
		const page = manual('querying.md');
		for (const row of [
			`| Filters in one request (\`lang\` is not counted) | ${c.MAX_FILTERS} |`,
			`| Values in one \`in\` / \`not_in\` list | ${c.MAX_IN_VALUES} |`,
			`| Length of one value | ${c.MAX_FILTER_VALUE_LENGTH} characters |`,
			`| Length of a \`like\` pattern | ${c.MAX_LIKE_LENGTH} characters |`,
			`| Wildcards (\`%\`, \`_\`) in a \`like\` pattern | ${c.MAX_LIKE_WILDCARDS} |`,
			`| Fields in \`sort\` | ${c.MAX_SORT_CLAUSES} |`,
		])
			expect(page).toContain(row);
	});
});

describe('the manual states what the service answers', () => {
	const PROBLEMS = [
		new errors.ValidationError(''),
		new errors.UnauthorizedError(''),
		new errors.NotFoundError(''),
		new errors.MethodNotAllowedError('POST', ['GET']),
		new errors.RateLimitError(''),
		new errors.BudgetExceededError(''),
		new errors.ResponseTooLargeError(''),
		new errors.FulltextNotConfiguredError('t'),
		new errors.AvNotConfiguredError('t', 'c'),
		new errors.ServiceError(''),
		new errors.RelationResolutionError('p', 't', null),
		new errors.TimeoutError(),
	];

	test('every problem example has the title and status its type is served with (RDA-527)', () => {
		const served = new Map(PROBLEMS.map((problem) => [problem.type, problem]));
		const examples = allPages().flatMap(({ page, text }) =>
			[...text.matchAll(/"type": "([^"]+)",\s+"title": "([^"]+)",\s+"status": (\d+)/g)].map(
				([, type = '', title, status]) => ({ page, type, title, status: Number(status) }),
			),
		);
		expect(examples.length).toBeGreaterThan(12);
		for (const example of examples) {
			const problem = served.get(example.type);
			expect(example).toEqual({
				...example,
				title: problem?.title ?? 'no such type',
				status: problem?.status ?? 0,
			});
		}
		expect(manual('security.md')).toContain(`"detail": "${new errors.TimeoutError().detail}"`);
	});

	test('a problem example has the status its introducing sentence names (RDA-1333)', () => {
		const pairs = allPages().flatMap(({ page, text }) =>
			[
				...text.matchAll(
					/([^\n]+):\n+```json\n\{\s+"type": "[^"]+",\s+"title": "[^"]+",\s+"status": (\d+)/g,
				),
			].flatMap(([, line = '', status]) => {
				const said = [...line.matchAll(/`([45]\d\d)\b/g)].at(-1)?.[1];
				return said === undefined ? [] : [{ page, line, said, status }];
			}),
		);
		expect(pairs.length).toBeGreaterThanOrEqual(3);
		for (const pair of pairs) expect(pair).toEqual({ ...pair, status: pair.said });
	});

	test('the migration guide names every status the API answers a GET with (RDA-1101)', () => {
		const listed = /^Statuses: .*$/m.exec(manual('migration_from_v1.md'))?.[0] ?? '';
		const branched =
			/^- \*\*Branch on `status`\.\*\* .*$/m.exec(manual('migration_from_v1.md'))?.[0] ?? '';
		const statuses = [...new Set(PROBLEMS.map((problem) => String(problem.status)))];
		expect(statuses.filter((status) => !listed.includes(`\`${status}\``))).toEqual([]);
		expect(statuses.filter((status) => !branched.includes(`\`${status}\``))).toEqual([]);
	});

	test('every X-Response-Time example has the shape the header is sent in (RDA-1472)', async () => {
		const sent = await withTiming(async () => new Response('x'))(new Request('http://localhost/'));
		const shape = /^\d+(\.\d+)?ms$/;
		expect(sent.headers.get('X-Response-Time') ?? '').toMatch(shape);
		const shown = allPages().flatMap(({ page, text }) =>
			[...text.matchAll(/X-Response-Time: ([\w.]*\w)/g)].map((match) => ({
				page,
				value: match[1] ?? '',
			})),
		);
		expect(shown.length).toBeGreaterThanOrEqual(2);
		expect(shown.filter(({ value }) => !shape.test(value))).toEqual([]);
	});

	test('the limit message is the one the validator writes (RDA-496)', () => {
		const refused = listRecordsQuerySchema.safeParse({ limit: '5000' });
		const message = refused.success ? '' : (refused.error.issues[0]?.message ?? '');
		const shown = allPages().flatMap(({ text }) =>
			[...text.matchAll(/"pointer": "limit", "message": "([^"]+)"/g)].map((match) => match[1]),
		);
		expect(shown.length).toBeGreaterThanOrEqual(3);
		expect([...new Set(shown)]).toEqual([message]);
	});

	test('no page offers the bare "auto", which is not a relation map (RDA-496)', () => {
		const texts = [
			...allPages(),
			{ page: 'openapi', text: read('src/docs/openapi.yaml') },
			{ page: 'mcp tools', text: read('src/mcp/tools.ts') },
		];
		for (const { page, text } of texts)
			expect({ page, bare: /`"auto"`|Use "auto"/.test(text) }).toEqual({ page, bare: false });
	});
});

describe('the set-up instructions work', () => {
	const scripts = () =>
		(JSON.parse(read('package.json')) as { scripts: Record<string, string> }).scripts;

	test('every `bun run <script>` a page names is a script of package.json (RDA-542)', () => {
		const named = allPages().flatMap(({ page, text }) =>
			[...text.matchAll(/bun run (?:--cwd \S+ )?([a-z][a-z:_-]*)(?![\w./])/g)].map((match) => ({
				page,
				script: match[1] ?? '',
			})),
		);
		expect(named.length).toBeGreaterThan(8);
		expect(named.filter(({ script }) => !(script in scripts()))).toEqual([]);
	});

	test('the OpenAPI document and the README state the package licence (RDA-557)', () => {
		const { license } = JSON.parse(read('package.json')) as { license: string };
		const spec = /^ {2}license:\n {4}name: (\S+)\n {4}url: (\S+)$/m.exec(
			read('src/docs/openapi.yaml'),
		);
		expect(spec?.[1]).toBe(license);
		expect(spec?.[2]).toBe(
			`https://www.gnu.org/licenses/${license.toLowerCase().replace(/-only$/, '')}.html`,
		);
		expect(/^## License\n\n(\S+)$/m.exec(read('README.md'))?.[1]).toBe(license);
		expect(readFileSync(join(REPO, 'License.md'), 'utf8')).toContain(
			'GNU AFFERO GENERAL PUBLIC LICENSE',
		);
	});

	test('the Bun version the pages and package.json ask for is the pinned one (RDA-542)', () => {
		const pinned = readFileSync(join(REPO, '.bun-version'), 'utf8').trim();
		const { engines } = JSON.parse(read('package.json')) as { engines: { bun: string } };
		expect(engines.bun).toBe(`>=${pinned}`);
		const asked = allPages().flatMap(({ text }) =>
			[...text.matchAll(/\[Bun\]\(https:\/\/bun\.sh\/\) v?([0-9][0-9.]*)/g)].map(
				(match) => match[1],
			),
		);
		expect(asked).toEqual([pinned, pinned, pinned]);
	});

	test('the .env block of deployment.md has the keys and values of .env.example (RDA-480)', () => {
		const settings = (text: string) =>
			Object.fromEntries(
				[...text.matchAll(/^([A-Z][A-Z0-9_]*)=(.*)$/gm)].map((match) => [match[1], match[2]]),
			);
		const block =
			/This mirrors[\s\S]*?```env\n([\s\S]*?)```/.exec(manual('deployment.md'))?.[1] ?? '';
		const example = settings(read('.env.example'));
		expect(Object.keys(example).length).toBeGreaterThan(25);
		expect(settings(block)).toEqual(example);
		for (const text of [block, read('.env.example')]) {
			expect(text).toContain('under REQUEST_TIMEOUT_MS (MCP too)');
			expect(text).not.toMatch(/only bound on \/mcp/);
		}
	});
});
