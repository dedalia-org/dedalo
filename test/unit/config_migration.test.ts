/**
 * v6→v7 config migration: the PHP `define()` parser and the value mapping.
 *
 * The parser is the risky half — it reads a language we cannot execute (no `php`
 * binary exists in the TS world, and v6's config.php is a PROGRAM: it includes
 * class.loader.php and would boot the app). So every syntax form a real v6 config
 * uses is pinned here, including the two that decide whether a migration is
 * CORRECT or merely plausible:
 *
 *  - a LIST OF CONSTANTS (`[DEDALO_IMAGE_QUALITY_ORIGINAL, '100MB', …]`) must
 *    resolve. The PHP-side extractor this ports rejects it and silently degrades
 *    the value to "runtime" → dropped, losing every *_AR_QUALITY setting.
 *  - a RUNTIME value (`$_SERVER`, `dirname()`, a function call) must NOT resolve.
 *    Baking a guess would write a wrong path into the .env and look like it worked.
 */

import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mergeMigratedEnv } from '../../scripts/lib/v6_config_migration.ts';
import {
	EnvValueRefusal,
	formatEnvValue,
	PHP_KEY_ALIASES,
	parseEnvFile,
} from '../../src/config/env.ts';
import { encodeEnvValue, V6_MIGRATION } from '../../src/config/migration_map.ts';
import { type DefineRecord, extractDefines } from '../../src/config/php_defines.ts';
import { updateServerNotices } from '../../src/config/update_hosts.ts';
import {
	migratedEnvLine,
	type PlannedKey,
	planV6Migration,
	unresolvedBootCriticalKeys,
} from '../../src/config/v6_config_migration.ts';
import {
	OFFICIAL_CODE_SERVER,
	OFFICIAL_ONTOLOGY_SERVER,
} from '../../src/core/install/install_plan.ts';

const FIXTURE_DIR = join(import.meta.dir, '..', 'fixtures', 'v6_config');

const parse = (php: string) => extractDefines([{ path: 'test.php', content: `<?php\n${php}` }]);
const defineOf = (php: string, name: string) => parse(php).records.get(name);

describe('PHP define() parser — value forms', () => {
	test('scalars: string, int, float, bool, null', () => {
		const r = parse(`
			define('S', 'hello');
			define('I', 10);
			define('F', 1.5);
			define('B', true);
			define('N', null);
		`);
		expect(r.records.get('S')?.value).toBe('hello');
		expect(r.records.get('I')?.value).toBe(10);
		expect(r.records.get('F')?.value).toBe(1.5);
		expect(r.records.get('B')?.value).toBe(true);
		expect(r.records.get('N')?.value).toBe(null);
	});

	test('list literal, and the both-syntaxes array() form', () => {
		expect(defineOf("define('L', ['a','b']);", 'L')?.value).toEqual(['a', 'b']);
		expect(defineOf("define('L', array('a','b'));", 'L')?.value).toEqual(['a', 'b']);
		expect(defineOf("define('E', []);", 'E')?.value).toEqual([]);
	});

	test('string-keyed map, including non-ASCII values', () => {
		const v = defineOf("define('M', ['lg-eng'=>'English','lg-ell'=>'Ελληνικά']);", 'M');
		expect(v?.value).toEqual({ 'lg-eng': 'English', 'lg-ell': 'Ελληνικά' });
	});

	test('nested map', () => {
		const v = defineOf("define('N', [['name'=>'a','url'=>'u']]);", 'N');
		expect(v?.value).toEqual([{ name: 'a', url: 'u' }]);
	});

	test('constant cross-reference and string concatenation fold', () => {
		const r = parse(`
			define('BASE', '/srv');
			define('SUB', 'media');
			define('PATH', BASE . '/' . SUB);
			define('ALIAS', BASE);
		`);
		expect(r.records.get('PATH')?.value).toBe('/srv/media');
		expect(r.records.get('ALIAS')?.value).toBe('/srv');
	});

	test('LIST OF CONSTANTS resolves (the bug in the PHP original)', () => {
		const r = parse(`
			define('Q_ORIG', 'original');
			define('Q_THUMB', 'thumb');
			define('AR', [Q_ORIG, '100MB', Q_THUMB]);
		`);
		const ar = r.records.get('AR');
		expect(ar?.kind).toBe('literal');
		expect(ar?.value).toEqual(['original', '100MB', 'thumb']);
	});

	test('a $var assigned a literal resolves', () => {
		const r = parse(`
			$handler = 'files';
			define('H', $handler);
		`);
		expect(r.records.get('H')?.value).toBe('files');
	});

	test('RUNTIME values never resolve — and are never baked', () => {
		for (const [name, php] of [
			['SRV', "define('SRV', $_SERVER['HTTP_HOST']);"],
			['DIR', "define('DIR', dirname(__FILE__, 2));"],
			['FN', "define('FN', fix_cascade_config_var('x', 'y'));"],
			['TERN', "define('TERN', php_sapi_name()==='cli' ? 'a' : 'b');"],
			['UNK', "define('UNK', SOME_CONST_DEFINED_ELSEWHERE);"],
			['INTERP', 'define(\'INTERP\', "host-$x");'],
		] as const) {
			const rec = defineOf(php, name);
			expect(rec?.kind).toBe('runtime');
			expect(rec?.value).toBe(null);
		}
	});

	// Each pair is what the PHP 8 CLI prints for the literal (RDA-1721). A dropped backslash
	// is a wrong password, or a wrong v6 password key, that no report line shows.
	test('a double-quoted string decodes the escapes of PHP and keeps every other backslash', () => {
		const pairs: readonly (readonly [string, string])[] = [
			[String.raw`"pa\sword\!9"`, String.raw`pa\sword\!9`],
			[String.raw`"C:\dir\'q\'"`, String.raw`C:\dir\'q\'`],
			[String.raw`"a\\b\"c\$d"`, String.raw`a\b"c$d`],
			[String.raw`"\n\r\t\v\e\f"`, '\n\r\t\v\x1b\f'],
			[String.raw`"x\x41\X42\x4g"`, 'xAB\x04g'],
			[String.raw`"\101\60z\8"`, String.raw`A0z\8`],
			[String.raw`"\u{e9}\u{1F600}"`, 'é😀'],
			['"cost$ 5$1"', 'cost$ 5$1'],
		];
		for (const [literal, value] of pairs) {
			expect(defineOf(`define('K', ${literal});`, 'K'), literal).toMatchObject({
				kind: 'literal',
				value,
			});
		}
		// CONTROL: single quotes know only \' and \\
		expect(defineOf(String.raw`define('K', 'a\n\'\\\x41');`, 'K')?.value).toBe(
			String.raw`a\n'\\x41`,
		);
	});

	test('a double-quoted string with no knowable text is runtime, never baked', () => {
		for (const literal of [
			'"host-$x"',
			'"host-{$x}"',
			'"host-${x}"',
			String.raw`"\xC3\xB1"`,
			String.raw`"\377"`,
			String.raw`"\u{zz}"`,
			String.raw`"\u{110000}"`,
		]) {
			expect(defineOf(`define('K', ${literal});`, 'K'), literal).toMatchObject({
				kind: 'runtime',
				value: null,
			});
		}
	});

	test('an escaped password reaches the .env reader as PHP held it', () => {
		const value = defineOf(String.raw`define('K', "pa\sword\!9\$x");`, 'K')?.value;
		const line = migratedEnvLine({ key: 'DB_PASSWORD', value: String(value) });
		expect(parseEnvFile(line).DB_PASSWORD).toBe(String.raw`pa\sword\!9$x`);
	});

	test('an integer with a leading zero is octal, as in PHP', () => {
		expect(defineOf("define('M', 0750);", 'M')?.value).toBe(488);
		expect(defineOf("define('M', 0.75);", 'M')?.value).toBe(0.75);
		expect(defineOf("define('M', 08);", 'M')?.kind).toBe('runtime');
	});

	test('a define in a branch without braces is conditional too; what follows is not', () => {
		const r = parse(`
			if (DEV) define('BARE', 1);
			else define('OTHER', 1);
			defined('GUARD') || define('GUARD', 1);
			if (DEV):
				define('COLON', 1);
				define('COLON2', 1);
			elseif (X):
				define('COLON3', 1);
			endif;
			foreach ($list as $one) define('LOOP', 1);
			$semicolon = ';';
			define('TOP', 1);
			if (DEV) { $a = 1; }
			define('AFTER_BLOCK', 1) ?>
			<?php define('AFTER_TAG', 1);
		`);
		const conditional = (name: string) => r.records.get(name)?.conditional;
		for (const name of ['BARE', 'OTHER', 'GUARD', 'COLON', 'COLON2', 'COLON3', 'LOOP'])
			expect(conditional(name), name).toBe(true);
		for (const name of ['TOP', 'AFTER_BLOCK', 'AFTER_TAG'])
			expect(conditional(name), name).toBe(false);
	});

	test('a variable assigned in a branch, or appended to, has no known value (RDA-1721)', () => {
		const r = parse(`
			$plain = 'a';
			define('PLAIN', $plain);
			$host = 'live';
			if (DEV) $host = 'dev';
			define('BARE', $host);
			$pass = 'live';
			if (DEV) { $pass = 'dev'; }
			define('BLOCK', $pass);
			$dir = '/srv';
			$dir .= '/media';
			define('APPENDED', $dir);
		`);
		expect(r.records.get('PLAIN')).toMatchObject({ kind: 'literal', value: 'a' });
		for (const name of ['BARE', 'BLOCK', 'APPENDED'])
			expect(r.records.get(name), name).toMatchObject({ kind: 'runtime', value: null });
	});

	// Each value is what PHP 8 defines; the reader took the first literal for all of them.
	test('a variable changed after its assignment has no known value (RDF-27)', () => {
		const changes: readonly string[] = [
			"$x[] = 'c';",
			"$x['k'] = 'c';",
			"$x['k'][] = 'c';",
			"if (DEV) { $x[] = 'c'; }",
			"if (DEV) $x['k'] = 'c';",
			"$x += ['z' => 'c'];",
			"$x /* c */ [] /* c */ = 'c';",
			"$x['n']++;",
			"$x['k'] .= 'c';",
			"$x['k'] ??= 'c';",
			"array_push($x, 'c');",
			"$n = array_push($x, 'c');",
			"define('OTHER', array_push($x, 'c'));",
			'unset($x[0]);',
			'sort($x);',
			"$y = $x = ['c'];",
			"foreach (['c'] as $x) {}",
			"foreach (['c'] as $k => $x) {}",
			"$y = &$x; $y[] = 'c';",
			'++$x;',
			'--$x;',
			"[$x] = [['c']];",
			"[$y, 'k' => [$x]] = $z;",
			'foreach ($z as [$y, $x]) {}',
			"$GLOBALS['x'] = 1;",
			"$GLOBALS['x'][] = 'c';",
			"$GLOBALS[$n] = 'c';",
		];
		for (const change of changes)
			expect(defineOf(`$x = ['a', 'b']; ${change} define('K', $x);`, 'K'), change).toMatchObject({
				kind: 'runtime',
				value: null,
			});
		// CONTROL: reading it changes nothing, and a new plain assignment gives it a value again
		for (const read of [
			"if ($x == ['a']) { $y = 1; }",
			"if ($x === ['a'] && $x != 1) { $y = 1; }",
			"$y = $x['k'];",
			'$y = count($x);',
			'foreach ($x as $k => $v) {}',
			"$x[] = 'c'; $x = ['a', 'b'];",
			'$y[$x] = 1;',
			'$y = [$x]; $y = [1, $x] == $z;',
			"$GLOBALS['y'] = 1;",
		])
			expect(defineOf(`$x = ['a', 'b']; ${read} define('K', $x);`, 'K'), read).toMatchObject({
				kind: 'literal',
				value: ['a', 'b'],
			});
	});

	test('a compared or tested variable hides no define behind it', () => {
		for (const test of ["$x == 'b'", "$x === 'b'", "($x = getenv('A'))"])
			expect(defineOf(`$x = 'a'; if (${test}) { define('K', 1); }`, 'K'), test).toMatchObject({
				value: 1,
				conditional: true,
			});
		expect(defineOf("define('K', '(');", 'K')).toMatchObject({ kind: 'literal', value: '(' });
	});

	test('an array element that is computed is no literal', () => {
		for (const element of ["$m['k']", '60*60', 'TOP-1', '~5'])
			expect(
				defineOf(`$m = ['k' => 'v']; define('TOP', 9); define('K', [${element}]);`, 'K'),
				element,
			).toMatchObject({ kind: 'runtime', value: null });
		expect(defineOf("define('K', ['k' => ['b', -1,],]);", 'K')?.value).toEqual({
			k: ['b', -1],
		});
		// an element with a key beside one without: neither may be dropped
		expect(defineOf("define('K', ['a', 'k' => 'b']);", 'K')?.kind).toBe('runtime');
	});

	test('a language added to a variable is reported, never cut from the settings (RDF-27)', () => {
		const plan = planV6Migration(
			extractDefines([
				{
					path: 'config.php',
					content: `<?php $langs = ['lg-spa']; $langs[] = 'lg-cat'; define('DEDALO_PROJECTS_DEFAULT_LANGS', $langs);`,
				},
			]).records,
		);
		expect(JSON.stringify(plan.notMigratable)).toContain('DEDALO_PROJECTS_DEFAULT_LANGS');
	});

	test('a define inside a branch is recorded but flagged conditional', () => {
		const r = parse(`
			if (!defined('SHOW_DEBUG')) {
				define('SHOW_DEBUG', true);
			}
			define('TOP', 1);
		`);
		expect(r.records.get('SHOW_DEBUG')?.conditional).toBe(true);
		expect(r.records.get('TOP')?.conditional).toBe(false);
	});

	test('PHP keeps the FIRST define; the redefinition is reported', () => {
		const r = parse(`
			define('X', 'first');
			define('X', 'second');
		`);
		expect(r.records.get('X')?.value).toBe('first');
		expect(r.duplicates).toContain('X');
	});

	test('comments are not code: a commented-out define is reported, never applied', () => {
		const r = parse(`
			// define('COMMENTED', 'nope');
			# define('HASHED', 'nope');
			define('REAL', 'yes');
		`);
		expect(r.records.has('COMMENTED')).toBe(false);
		expect(r.records.has('HASHED')).toBe(false);
		expect(r.commentedOut).toEqual(['COMMENTED', 'HASHED']);
		expect(r.records.get('REAL')?.value).toBe('yes');
	});

	test('a name both commented AND defined is not a "commented-out" default', () => {
		const r = parse(`
			// define('IP_API', ['url'=>'example']);
			define('IP_API', ['url'=>'real']);
		`);
		expect(r.commentedOut).toEqual([]);
		expect(r.records.get('IP_API')?.value).toEqual({ url: 'real' });
	});

	test('includes are seen and reported, never followed', () => {
		const r = parse("include dirname(__FILE__) . '/../private/config.inc';");
		expect(r.includes).toHaveLength(1);
		expect(r.includes[0]?.raw).toContain('config.inc');
		expect(r.records.size).toBe(0);
	});

	test('`include $path` names the file it skipped (the real v6 stub layout)', () => {
		// A real v6 config.php is:
		//     $path = dirname(dirname(dirname(__FILE__))) . '/private/config.inc';
		//     include $path;
		// The include statement mentions NO filename, so without resolving $path back
		// to its source the report could not tell the operator which file it skipped —
		// and they would get a silently empty migration.
		const r = parse(`
			$path = dirname(dirname(dirname(__FILE__))) . '/private/config.inc';
			include $path;
		`);
		expect(r.records.size).toBe(0);
		expect(r.includes).toHaveLength(1);
		expect(r.includes[0]?.raw).toContain('$path');
		expect(r.includes[0]?.raw).toContain('config.inc'); // the skipped file is NAMED
	});
});

describe('value encoding for the .env line format', () => {
	test('scalars, booleans and numbers', () => {
		expect(encodeEnvValue('x')).toBe('x');
		expect(encodeEnvValue(true)).toBe('true');
		expect(encodeEnvValue(false)).toBe('false');
		expect(encodeEnvValue(10)).toBe('10');
	});

	test('arrays and maps go out as JSON — the one encoding every v7 reader accepts', () => {
		expect(encodeEnvValue(['a', 'b'])).toBe('["a","b"]');
		expect(encodeEnvValue({ k: 'v' })).toBe('{"k":"v"}');
	});

	test('PHP null = "unset": the key is SKIPPED so the engine default stands', () => {
		expect(encodeEnvValue(null)).toBe(null);
		expect(encodeEnvValue(undefined)).toBe(null);
	});

	test('a JSON value with .env metacharacters survives a parseEnvFile round-trip', () => {
		// IP_API's value carries BOTH '#' and '$' — the reason config_persist writes
		// JSON raw rather than through envQuote.
		const value = encodeEnvValue({ href: 'https://ip-api.com/#$ip' }) as string;
		const round = parseEnvFile(`IP_API=${value}\n`);
		expect(JSON.parse(round.IP_API as string)).toEqual({ href: 'https://ip-api.com/#$ip' });
	});
});

describe('the mapping applied to a REAL v6 config (the vendored fixture)', () => {
	const files = ['config.php', 'config_db.php', 'config_areas.php', 'config_core.php'].map(
		(name) => ({ path: name, content: readFileSync(join(FIXTURE_DIR, name), 'utf8') }),
	);
	const extracted = extractDefines(files);

	test('the renamed key is emitted under its NEW name, never the retired one', () => {
		const rule = V6_MIGRATION.DEDALO_PREFIX_TIPOS;
		expect(rule?.cls).toBe('RENAMED');
		expect(rule?.target).toBe('ACTIVE_ONTOLOGY_TLDS');

		const record = extracted.records.get('DEDALO_PREFIX_TIPOS');
		expect(record?.kind).toBe('literal');
		expect(encodeEnvValue(record?.value)).toContain('"dd"');
	});

	test('the AR_QUALITY families survive (they are lists of constants)', () => {
		for (const key of [
			'DEDALO_IMAGE_AR_QUALITY',
			'DEDALO_AV_AR_QUALITY',
			'DEDALO_PDF_AR_QUALITY',
		]) {
			const record = extracted.records.get(key);
			expect(record?.kind).toBe('literal');
			expect(Array.isArray(record?.value)).toBe(true);
			expect((record?.value as unknown[]).length).toBeGreaterThan(1);
		}
	});

	test('binary paths are reshaped from a v6 DIRECTORY to a v7 executable path', () => {
		const rule = V6_MIGRATION.MAGICK_PATH;
		expect(rule?.target).toBe('DEDALO_MAGICK_PATH');
		expect(rule?.transform?.('/usr/bin/')).toBe('/usr/bin/magick');
		// an install that already points at the binary is left alone
		expect(rule?.transform?.('/opt/homebrew/bin/magick')).toBe('/opt/homebrew/bin/magick');
	});

	test('API_WEB_USER_CODE_MULTIPLE: real entries migrate, the stock placeholder does not', () => {
		const rule = V6_MIGRATION.API_WEB_USER_CODE_MULTIPLE;
		expect(rule?.cls).toBe('SAME');
		expect(rule?.target).toBe('API_WEB_USER_CODE_MULTIPLE');

		// the vendored stock config carries ONE empty placeholder → key skipped, so a
		// migrated install does not log "1 of 1 entries were DROPPED" on every boot
		const record = extracted.records.get('API_WEB_USER_CODE_MULTIPLE');
		expect(record?.kind).toBe('literal');
		expect(encodeEnvValue(rule?.transform?.(record?.value))).toBeNull();

		const real = { db_name: 'web_my_entity', code: 'abc', api_ui: null };
		const out = encodeEnvValue(rule?.transform?.([real, { db_name: '', code: '', api_ui: null }]));
		expect(JSON.parse(out as string)).toEqual([real]);
	});

	test('RCX-217: the v6 backup root reaches DEDALO_BACKUP_DIR as <root>/db, never the code-staging key', () => {
		// the v7 key named DEDALO_BACKUP_PATH is the code-update staging root: no v6 value lands there
		for (const rule of Object.values(V6_MIGRATION))
			expect(rule.target).not.toBe('DEDALO_BACKUP_PATH');
		const php = `define('DEDALO_BACKUP_PATH', '/mnt/vol/backups');
define('DEDALO_BACKUP_PATH_DB', DEDALO_BACKUP_PATH . '/db/');`;
		const record = defineOf(php, 'DEDALO_BACKUP_PATH_DB');
		const rule = V6_MIGRATION.DEDALO_BACKUP_PATH_DB;
		expect(rule?.target).toBe('DEDALO_BACKUP_DIR');
		expect(rule?.transform?.(record?.value)).toBe('/mnt/vol/backups/db');
		// the stock v6 root is dirname(): runtime, reported NOT MIGRATABLE, never guessed
		const stock = extracted.records.get('DEDALO_BACKUP_PATH_DB');
		expect(stock?.kind).toBe('runtime');
	});

	test('RDA-911: an update list naming the v6 official server is written with the v7 one; a mirror passes', () => {
		// the stock config: both keys name master.dedalo.dev, which offers no v7 release
		for (const [key, official] of [
			['CODE_SERVERS', OFFICIAL_CODE_SERVER],
			['ONTOLOGY_SERVERS', OFFICIAL_ONTOLOGY_SERVER],
		] as const) {
			const rule = V6_MIGRATION[key];
			const stock = extracted.records.get(key)?.value as { url: string }[];
			expect(stock.map((entry) => new URL(entry.url).hostname)).toEqual(['master.dedalo.dev']);
			expect(rule?.transform?.(stock)).toEqual([official]);
		}
		const mirror = {
			name: 'Mirror',
			url: 'https://mirror.example.org/api/v1/json/',
			code: 'own-code',
		};
		const v6 = {
			name: 'Own name',
			url: 'https://master.dedalo.dev/x',
			code: 'own-code',
			tlds: ['dd'],
		};
		expect(V6_MIGRATION.CODE_SERVERS?.transform?.([mirror, v6])).toEqual([
			mirror,
			{ ...v6, url: OFFICIAL_CODE_SERVER.url, code: OFFICIAL_CODE_SERVER.code },
		]);
		const record = { kind: 'literal', value: [mirror, v6] } as DefineRecord;
		const notices = updateServerNotices(
			new Map<string, Pick<DefineRecord, 'kind' | 'value'>>([
				['CODE_SERVERS', record],
				['ONTOLOGY_SERVERS', { kind: 'runtime', value: null }],
			]),
		);
		expect(notices.length).toBe(1);
		expect(planV6Migration(new Map([['CODE_SERVERS', record]])).notices).toEqual(notices);
		expect(notices[0]).toContain(`(${OFFICIAL_CODE_SERVER.url}): 1.`);
		expect(notices[0]).toContain('carried unchanged: 1.');
		expect(notices[0], 'the report prints no v6 value').not.toContain('mirror.example.org');
	});

	test('the MariaDB connection moves to the DEDALO_DIFFUSION_DB_* family', () => {
		expect(V6_MIGRATION.MYSQL_DEDALO_HOSTNAME_CONN?.target).toBe('DEDALO_DIFFUSION_DB_HOST');
		expect(V6_MIGRATION.MYSQL_DEDALO_PASSWORD_CONN?.target).toBe('DEDALO_DIFFUSION_DB_PASSWORD');
	});

	test('derived paths are DROPPED with a reason, never migrated as literals', () => {
		for (const key of ['DEDALO_ROOT_PATH', 'DEDALO_CORE_URL', 'DEDALO_API_URL']) {
			const rule = V6_MIGRATION[key];
			expect(rule?.cls).toBe('DROPPED');
			expect(rule?.reason).toBeTruthy();
		}
	});
});

/**
 * The .env WRITER (RCY-310 / RCY-402) — driven through the SAME library the CLI runs
 * (scripts/lib/v6_config_migration.ts), never a re-implementation in the gate: the old
 * leg re-wrote the merge rule here and wrote `${key}=${value}` raw, so it stayed green
 * while the real script emitted lines the engine's own reader refused or misread.
 */
/** A planned line as planV6Migration produces it. */
const plannedKey = (key: string, value: string): PlannedKey => ({
	key,
	value,
	from: key,
	rule: { cls: 'SAME', target: key },
});

describe('the boot-critical verdict judges the plan AND the target (RDA-197)', () => {
	const complete = [
		{ key: 'ENTITY', value: 'test_entity' },
		{ key: 'DB_NAME', value: 'test_db' },
		{ key: 'DB_HOST', value: 'localhost' },
		{ key: 'DB_USER', value: 'test_user' },
		{ key: 'DEDALO_APPLICATION_LANGS', value: '{"lg-eng":"English"}' },
		{ key: 'DEDALO_APPLICATION_LANGS_DEFAULT', value: 'lg-eng' },
		{ key: 'DEDALO_DATA_LANG_DEFAULT', value: 'lg-eng' },
		{ key: 'DEDALO_PROJECTS_DEFAULT_LANGS', value: '["lg-eng"]' },
	];
	const withoutHost = complete.filter(({ key }) => key !== 'DB_HOST');

	/** The verdict of `planned` against a target file holding `body` (null: no file). */
	const verdict = (
		planned: readonly { key: string; value: string }[],
		body: string | null,
	): string[] => {
		const dir = mkdtempSync(join(tmpdir(), 'boot-critical-'));
		try {
			const target = join(dir, '.env');
			if (body !== null) writeFileSync(target, body);
			return unresolvedBootCriticalKeys(planned, target);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	};

	test('unresolved: neither planned nor in the target, or there with no value', () => {
		expect(verdict(complete, null)).toEqual([]);
		expect(verdict(withoutHost, null)).toEqual(['DB_HOST']);
		expect(verdict(withoutHost, 'DB_NAME=x\n')).toEqual(['DB_HOST']);
		// the target's line wins the merge, so an empty one leaves the key unset
		expect(verdict(complete, 'DB_HOST=\n')).toEqual(['DB_HOST']);
	});

	test('a value the engine refuses at boot resolves nothing and is not written (RDA-1720)', () => {
		const php = `
define('DEDALO_HOSTNAME_CONN', '');
define('DEDALO_DATABASE_CONN', 'v6_db');
define('DEDALO_PROJECTS_DEFAULT_LANGS', array());
define('DEDALO_APPLICATION_LANGS', array());`;
		const v6 = ['DEDALO_HOSTNAME_CONN', 'DEDALO_DATABASE_CONN', 'DEDALO_PROJECTS_DEFAULT_LANGS'];
		const names = [...v6, 'DEDALO_APPLICATION_LANGS'];
		const { planned } = planV6Migration(
			new Map(names.map((name) => [name, defineOf(php, name) as DefineRecord])),
		);
		expect(planned.map(({ key }) => key)).toEqual(['DB_NAME']);
		const refused = ['DB_HOST', 'DEDALO_APPLICATION_LANGS', 'DEDALO_PROJECTS_DEFAULT_LANGS'];
		const others = complete.filter(({ key }) => !refused.includes(key));
		expect(verdict([...others, ...planned], null)).toEqual(refused);
		// the same rule for a line already in the target
		expect(verdict(complete, 'DEDALO_PROJECTS_DEFAULT_LANGS=[]\n')).toEqual([
			'DEDALO_PROJECTS_DEFAULT_LANGS',
		]);
		// a list where the engine reads a map, and a map where it reads a list, stop the boot too
		expect(verdict(complete, 'DEDALO_APPLICATION_LANGS=["lg-eng"]\n')).toEqual([
			'DEDALO_APPLICATION_LANGS',
		]);
		expect(verdict(complete, 'DEDALO_PROJECTS_DEFAULT_LANGS={"lg-eng":"English"}\n')).toEqual([
			'DEDALO_PROJECTS_DEFAULT_LANGS',
		]);
	});

	test('resolved: set in the target by hand, under the key or the spelling the engine also reads', () => {
		expect(verdict(withoutHost, 'DB_HOST=db.local\n')).toEqual([]);
		const alias = PHP_KEY_ALIASES.DB_HOST;
		expect(alias).toBeString();
		expect(verdict(withoutHost, `${alias}=db.local\n`)).toEqual([]);
	});
});

describe('the .env writer (formatEnvValue + mergeMigratedEnv)', () => {
	/** Values a v6 config really carries, and the shapes that break a naive writer. */
	const ADVERSARIAL: readonly string[] = [
		'',
		'plain',
		'with space',
		'trailing space ',
		' leading',
		'a # b',
		'a #b',
		'#hash-first',
		'x#y',
		'"double"',
		"'single'",
		`both ' and "`,
		"it's # here",
		'["glb","gltf"]',
		'{"db_name":"web","code":"a b"}',
		'[{"a":"x # y"}]',
		'$HOME/not/expanded',
		'back\\slash',
		'=equals=',
		'ünïcödé — dash',
	];

	test('every value reads back EXACTLY through the engine reader (round-trip)', () => {
		for (const value of ADVERSARIAL) {
			const line = migratedEnvLine({ key: 'K', value });
			expect({ value, read: parseEnvFile(line).K }).toEqual({ value, read: value });
		}
	});

	test('JSON and plain values are written bare (readable by hand), not wrapped', () => {
		expect(formatEnvValue('["glb","gltf"]')).toBe('["glb","gltf"]');
		expect(formatEnvValue('plain')).toBe('plain');
		expect(formatEnvValue('')).toBe('""');
	});

	test('a value no .env line can carry is REFUSED, not mangled', () => {
		for (const value of ['line\nbreak', 'carriage\rreturn', 'nul\0byte']) {
			expect(() => formatEnvValue(value)).toThrow(EnvValueRefusal);
		}
	});

	/** Every merge leg's scratch dir, removed after the file (a .env + backups each). */
	const scratchDirs: string[] = [];
	const scratch = (): string => {
		const dir = mkdtempSync(join(tmpdir(), 'dedalo-mig-'));
		scratchDirs.push(dir);
		return dir;
	};
	afterAll(() => {
		for (const dir of scratchDirs) rmSync(dir, { recursive: true, force: true });
	});

	test('merge: an existing key is never rewritten, new keys appended, comments kept, backup copied', () => {
		const dir = scratch();
		const target = join(dir, '.env');
		const original = '# operator notes\nENTITY=mine\nDB_HOST=db.internal\n';
		writeFileSync(target, original);
		const result = mergeMigratedEnv({
			target,
			header: ['migrated from v6 (gate)'],
			now: 1,
			planned: [plannedKey('ENTITY', 'from_v6'), plannedKey('DB_NAME', 'a # b')],
		});
		expect(result.fresh.map((p) => p.key)).toEqual(['DB_NAME']);
		expect(result.already.map((p) => p.key)).toEqual(['ENTITY']);
		const after = parseEnvFile(readFileSync(target, 'utf8'));
		expect(after.ENTITY).toBe('mine'); // the operator's line stands
		expect(after.DB_HOST).toBe('db.internal');
		expect(after.DB_NAME).toBe('a # b'); // quoted by the writer, read back whole
		expect(readFileSync(target, 'utf8')).toContain('# operator notes');
		expect(result.backupPath).toBe(`${target}.bak.1`);
		expect(readFileSync(`${target}.bak.1`, 'utf8')).toBe(original); // a COPY: target never moved away
		expect(statSync(target).mode & 0o777).toBe(0o600);
		expect(readdirSync(dir).sort()).toEqual(['.env', '.env.bak.1']); // no tmp left behind
	});

	// RCZ-146: the engine reads a key's PHP-catalog alias when the key itself is absent
	// (env.ts readEnv), so an operator's `DEDALO_MEDIA_PATH=…` IS their MEDIA_PATH: appending
	// MEDIA_PATH with the v6 value would silently overrule it. A retired spelling is kept too
	// (config.ts refuses the boot on it: the operator renames it, never the migration).
	test('merge: a key the target defines under its alias or a retired spelling is never appended over it', () => {
		const dir = scratch();
		const target = join(dir, '.env');
		const original = 'DEDALO_MEDIA_PATH=/srv/new_media\nDATA_LANG=lg-cat\n';
		writeFileSync(target, original);
		const result = mergeMigratedEnv({
			target,
			header: ['migrated from v6 (gate)'],
			now: 2,
			planned: [
				plannedKey('MEDIA_PATH', '/srv/v6_media'),
				plannedKey('DEDALO_DATA_LANG', 'lg-spa'),
				plannedKey('DB_NAME', 'dedalo_v6'),
			],
		});
		expect(result.fresh.map((p) => p.key)).toEqual(['DB_NAME']);
		expect(result.already.map((p) => [p.key, p.presentAs])).toEqual([
			['MEDIA_PATH', 'DEDALO_MEDIA_PATH'],
			['DEDALO_DATA_LANG', 'DATA_LANG'],
		]);
		const after = parseEnvFile(readFileSync(target, 'utf8'));
		expect(after.MEDIA_PATH).toBeUndefined();
		expect(after.DEDALO_MEDIA_PATH).toBe('/srv/new_media');
		expect(after.DEDALO_DATA_LANG).toBeUndefined();
		expect(after.DB_NAME).toBe('dedalo_v6');
	});

	test('merge: a refused value leaves the target untouched (formatted before any write)', () => {
		const dir = scratch();
		const target = join(dir, '.env');
		writeFileSync(target, 'ENTITY=mine\n');
		expect(() =>
			mergeMigratedEnv({
				target,
				header: [],
				planned: [plannedKey('GOOD', 'ok'), plannedKey('BAD', 'two\nlines')],
			}),
		).toThrow(EnvValueRefusal);
		expect(readFileSync(target, 'utf8')).toBe('ENTITY=mine\n');
		expect(readdirSync(dir)).toEqual(['.env']); // no tmp, no backup
	});

	test('the real v6 fixture: every planned line reads back as planned', () => {
		const files = ['config.php', 'config_db.php', 'config_core.php', 'config_areas.php'].map(
			(name) => ({ path: name, content: readFileSync(join(FIXTURE_DIR, name), 'utf8') }),
		);
		const plan = planV6Migration(extractDefines(files).records);
		expect(plan.planned.length).toBeGreaterThan(50);
		const env = parseEnvFile(plan.planned.map(migratedEnvLine).join('\n'));
		for (const p of plan.planned)
			expect({ key: p.key, read: env[p.key] }).toEqual({ key: p.key, read: p.value });
	});
});
