/**
 * API_WEB_USER_CODE_MULTIPLE reader (readPublicationApiUsers) — the publication_api
 * maintenance widget's Swagger-docu buttons come from it. The api_ui address reaches
 * window.open, so only http(s)/root-relative survives.
 */

import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { join } from 'node:path';
import { encodeEnvValue, V6_MIGRATION } from '../../src/config/migration_map.ts';
import { extractDefines } from '../../src/config/php_defines.ts';
import {
	readList,
	readPublicationApiUsers,
	readPublicationApiV2Url,
	readToolRoots,
} from '../../src/config/readers.ts';

const ROOT = join(import.meta.dir, '..', '..');

const KEY = 'API_WEB_USER_CODE_MULTIPLE';
const saved = process.env[KEY];

afterEach(() => {
	if (saved === undefined) delete process.env[KEY];
	else process.env[KEY] = saved;
});

const read = (value: string) => {
	process.env[KEY] = value;
	const errors = spyOn(console, 'error').mockImplementation(() => {});
	try {
		return { users: readPublicationApiUsers(KEY), logged: errors.mock.calls.length };
	} finally {
		errors.mockRestore();
	}
};

describe('readPublicationApiUsers', () => {
	test('valid entries pass, api_ui defaults to null', () => {
		const { users, logged } = read(
			JSON.stringify([
				{ db_name: 'web_a', code: 'c1' },
				{ db_name: 'web_b', code: 'c2', api_ui: 'https://example.org/docu/ui/' },
				{ db_name: 'web_c', code: 'c3', api_ui: '/dedalo/publication/server_api/v1/docu/ui/' },
			]),
		);
		// The floor: the reader yields entries at all — so the toEqual([]) verdicts
		// below are refusals, not a reader that returns nothing (gate_vacuity).
		expect(users).toHaveLength(3);
		expect(users).toEqual([
			{ db_name: 'web_a', code: 'c1', api_ui: null },
			{ db_name: 'web_b', code: 'c2', api_ui: 'https://example.org/docu/ui/' },
			{ db_name: 'web_c', code: 'c3', api_ui: '/dedalo/publication/server_api/v1/docu/ui/' },
		]);
		expect(logged).toBe(0);
	});

	test('a non-http(s) api_ui is dropped to the default, loudly', () => {
		for (const bad of ['javascript:alert(1)', 'data:text/html,x', '//evil.example/']) {
			const { users, logged } = read(
				JSON.stringify([{ db_name: 'web_a', code: 'c', api_ui: bad }]),
			);
			expect(users).toEqual([{ db_name: 'web_a', code: 'c', api_ui: null }]);
			expect(logged).toBe(1);
		}
	});

	test('entries without string db_name/code are dropped, loudly', () => {
		const { users, logged } = read(
			JSON.stringify([
				{ db_name: 'web_a', code: 'c' },
				{ db_name: 'web_b' },
				{ code: 'x' },
				'str',
				null,
			]),
		);
		expect(users).toEqual([{ db_name: 'web_a', code: 'c', api_ui: null }]);
		expect(logged).toBe(1);
	});

	test('malformed / non-array JSON refuses to [], loudly', () => {
		for (const bad of ['web_a,code', '{"db_name":"web_a","code":"c"}']) {
			const { users, logged } = read(bad);
			expect(users).toEqual([]);
			expect(logged).toBe(1);
		}
	});

	// Empty only: deleting the key would fall through to ../private/.env (readEnv
	// precedence), which on an installation may hold real entries.
	test('empty = no users', () => {
		expect(read('').users).toEqual([]);
		expect(read('  ').users).toEqual([]);
	});
});

describe('readToolRoots (RDA-1309): what it drops, it says', () => {
	const TOOLS_KEY = 'DEDALO_ADDITIONAL_TOOLS';
	const savedTools = process.env[TOOLS_KEY];
	afterEach(() => {
		if (savedTools === undefined) delete process.env[TOOLS_KEY];
		else process.env[TOOLS_KEY] = savedTools;
	});
	const readRoots = (value: string) => {
		process.env[TOOLS_KEY] = value;
		const errors = spyOn(console, 'error').mockImplementation(() => {});
		try {
			const roots = readToolRoots(TOOLS_KEY);
			return { roots, lines: errors.mock.calls.map((call) => String(call[0])) };
		} finally {
			errors.mockRestore();
		}
	};
	const GOOD = { path: '/srv/custom_tools', url: '/custom_tools/' };
	const KEPT = { path: '/srv/custom_tools', url: '/custom_tools' };

	test('a valid list and an empty value are silent', () => {
		expect(readRoots(JSON.stringify([GOOD]))).toEqual({ roots: [KEPT], lines: [] });
		expect(readRoots('  ')).toEqual({ roots: [], lines: [] });
	});

	test('a value that is not JSON, or not an array, names the key', () => {
		for (const bad of [`${JSON.stringify([GOOD])},{"path":"/x"}`, JSON.stringify(GOOD)]) {
			const { roots, lines } = readRoots(bad);
			expect(roots).toHaveLength(0);
			expect(lines).toHaveLength(1);
			expect(lines[0]).toContain(TOOLS_KEY);
		}
	});

	test('each dropped entry has its line; the good ones stay', () => {
		const { roots, lines } = readRoots(
			JSON.stringify([
				{ path: '/srv/a', url: 'https://museum.example/a' },
				GOOD,
				{ path: '/srv/b' },
				null,
				{ path: '/srv/c', url: '//museum.example/c' },
			]),
		);
		expect(roots).toEqual([KEPT]);
		expect(lines).toHaveLength(4);
		expect(lines.every((line) => line.includes(TOOLS_KEY))).toBe(true);
		expect(lines[0]).toContain('entry 1');
		expect(lines[0]).toContain('https://museum.example/a');
		expect(lines[1]).toContain('entry 3');
	});
});

// v6 define() → migration rule → .env line → reader: what the migrator writes is
// what the panel reads, with nothing reported as dropped at boot.
describe('v6 migration round-trip', () => {
	const migrate = (php: string): string | null => {
		const record = extractDefines([{ path: 'config.php', content: `<?php\n${php}` }]).records.get(
			KEY,
		);
		expect(record?.kind).toBe('literal');
		const rule = V6_MIGRATION[KEY];
		return encodeEnvValue(rule?.transform ? rule.transform(record?.value) : record?.value);
	};

	test('real v6 entries reach the reader intact, the placeholder is left out', () => {
		const line = migrate(`define('${KEY}', [
			['db_name' => 'web_a', 'code' => 'c1', 'api_ui' => null],
			['db_name' => '', 'code' => '', 'api_ui' => null],
			['db_name' => 'web_b', 'code' => 'c2', 'api_ui' => 'https://example.org/docu/ui/'],
		]);`);
		expect(line).not.toBeNull();
		const { users, logged } = read(line as string);
		expect(users).toEqual([
			{ db_name: 'web_a', code: 'c1', api_ui: null },
			{ db_name: 'web_b', code: 'c2', api_ui: 'https://example.org/docu/ui/' },
		]);
		expect(logged).toBe(0);
	});

	test('the stock v6 placeholder alone writes no key (a verbatim copy would warn every boot)', () => {
		const stock = `define('${KEY}', [['db_name' => '', 'code' => '', 'api_ui' => null]]);`;
		expect(migrate(stock)).toBeNull();
		// the counterfactual: copied verbatim, the reader drops it loudly
		const verbatim = encodeEnvValue(
			extractDefines([{ path: 'config.php', content: `<?php\n${stock}` }]).records.get(KEY)?.value,
		);
		const { users, logged } = read(verbatim as string);
		expect(users).toEqual([]);
		expect(logged).toBe(1);
	});
});

// The panel end: config is frozen at import, so the widget is booted in a child
// process with the key set. The widget's whole-body catch would answer [] on any
// failure, so a non-empty list proves the value reached the eager payload.
describe('publication_api widget', () => {
	test('serves the configured users as api_web_user_code_multiple', () => {
		const snippet = `const { widget } = await import('./src/core/area_maintenance/widgets/publication_api.ts');
const value = await widget.eagerValue();
console.log(JSON.stringify(value.api_web_user_code_multiple));
process.exit(0);`;
		const child = Bun.spawnSync(['bun', '-e', snippet], {
			cwd: ROOT,
			env: {
				...process.env,
				[KEY]: JSON.stringify([
					{ db_name: 'web_a', code: 'c1' },
					{ db_name: 'web_b', code: 'c2', api_ui: 'javascript:alert(1)' },
				]),
			} as Record<string, string>,
			stdout: 'pipe',
			stderr: 'pipe',
		});
		expect(child.exitCode).toBe(0);
		const lines = child.stdout.toString().trim().split('\n');
		expect(JSON.parse(lines[lines.length - 1] ?? '')).toEqual([
			{ db_name: 'web_a', code: 'c1', api_ui: null },
			{ db_name: 'web_b', code: 'c2', api_ui: null },
		]);
	}, 60_000);
});

describe('readPublicationApiV2Url', () => {
	const V2 = 'DEDALO_PUBLICATION_API_V2_URL';
	const savedV2 = process.env[V2];
	afterEach(() => {
		if (savedV2 === undefined) delete process.env[V2];
		else process.env[V2] = savedV2;
	});
	const readV2 = (value: string) => {
		process.env[V2] = value;
		const errors = spyOn(console, 'error').mockImplementation(() => {});
		try {
			return { url: readPublicationApiV2Url(V2), logged: errors.mock.calls.length };
		} finally {
			errors.mockRestore();
		}
	};

	test('absolute http(s) passes, trailing slash dropped', () => {
		expect(readV2('https://pub.example.org/publication/server_api/v2/')).toEqual({
			url: 'https://pub.example.org/publication/server_api/v2',
			logged: 0,
		});
	});

	// Root-relative is REFUSED since 2026-11-28 (WC-2026-11-28-publication-api-docs-from-pairing):
	// the browser resolves it against the work host, which never serves the v2 API.
	test('unset/empty → null silently; root-relative and unsafe → null loudly', () => {
		expect(readV2('')).toEqual({ url: null, logged: 0 });
		for (const bad of [
			'/publication/server_api/v2',
			'javascript:alert(1)',
			'data:text/html,x',
			'//evil.example/',
			'/',
			'///',
			'https://',
			'https:///x',
		]) {
			expect(readV2(bad)).toEqual({ url: null, logged: 1 });
		}
	});
});

describe('a list value the engine cannot read as written is said once, and not echoed', () => {
	const linesOf = (work: () => void): string[] => {
		const errors = spyOn(console, 'error').mockImplementation(() => {});
		try {
			work();
			return errors.mock.calls.map((call) => String(call[0]));
		} finally {
			errors.mockRestore();
		}
	};

	test('readList: broken JSON is cut at its commas, with one line per process', () => {
		const KEY = 'DEDALO_AR_EXCLUDE_COMPONENTS';
		const saved = process.env[KEY];
		try {
			process.env[KEY] = '["test17","test52"]';
			expect(linesOf(() => expect(readList(KEY)).toEqual(['test17', 'test52']))).toEqual([]);
			process.env[KEY] = 'test17, test52';
			expect(linesOf(() => expect(readList(KEY)).toEqual(['test17', 'test52']))).toEqual([]);
			process.env[KEY] = '["test17","test52"';
			const lines = linesOf(() => {
				readList(KEY);
				readList(KEY);
			});
			expect(lines).toHaveLength(1);
			expect(lines[0]).toContain(KEY);
			expect(lines[0]).not.toContain('test17');
		} finally {
			if (saved === undefined) delete process.env[KEY];
			else process.env[KEY] = saved;
		}
	});

	test('DEDALO_LANG_EQUIVALENCES: each dropped group and value has its line; the good ones stay', () => {
		const boot = (value: string) => {
			const child = Bun.spawnSync(
				[
					process.execPath,
					'-e',
					"const { config } = await import('./src/config/config.ts'); console.log(JSON.stringify(config.lang.equivalences))",
				],
				{
					cwd: join(import.meta.dir, '..', '..'),
					env: { ...process.env, DEDALO_LANG_EQUIVALENCES: value },
					stdout: 'pipe',
					stderr: 'pipe',
				},
			);
			const lines = child.stderr.toString().split('\n');
			return {
				groups: JSON.parse(child.stdout.toString()),
				said: lines.filter((line) => line.includes('DEDALO_LANG_EQUIVALENCES')),
			};
		};
		expect(boot('[["lg-cat","lg-vlca"]]')).toEqual({ groups: [['lg-cat', 'lg-vlca']], said: [] });
		const { groups, said } = boot('[["lg-spa"],"lg-eng",["lg-cat","lg-vlca","cat"]]');
		expect(groups).toEqual([['lg-cat', 'lg-vlca']]);
		expect(said).toHaveLength(3);
	}, 60_000);
});
