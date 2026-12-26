/**
 * ReDoS — the OPS area (install / update / publication host / maintenance / db
 * / mailer / config render / property census / geo params) of the W3 ReDoS
 * lint (test/unit/redos_lint_tripwire.test.ts, RC deep audit, the G2 class).
 *
 * Two kinds of legs:
 *
 *  - TIMING PROOFS (`ReDoS proof: …`), one per file the lint's UNPROVEN table
 *    exempts: the code holding a regex the static checker cannot prove (a
 *    pattern built at runtime) is driven with adversarial input at N and 4N
 *    and must scale at most linearly (test/helpers/linear_timing.ts).
 *
 *  - DIFFERENTIALS, one describe per rewritten file: the RETIRED regex,
 *    verbatim, is the oracle; the linear rewrite must answer the same on
 *    seeded random inputs built from hostile and realistic fragments (short —
 *    the oracle is the slow one). A rewrite that changed behaviour on any input
 *    the generator reaches is red here.
 */

import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { trimChars, trimEndChars } from '../../src/config/linear_text.ts';
import { markdownLinksToText } from '../../src/config/render.ts';
import { isArchiveDamage, isHostBoundFailure } from '../../src/core/area_maintenance/backup.ts';
import { tipoTld } from '../../src/core/area_maintenance/widgets/export_hierarchy.ts';
import { indexSwapPlan } from '../../src/core/db/db_assets.ts';
import {
	isTransactionControlStatement,
	nonTransactionalLockClass,
	parseStatementTimeoutDirective,
	savepointStatementOf,
} from '../../src/core/db/postgres.ts';
import {
	bodyHoldsSessionStatement,
	isSessionStateStatement,
	sqlStatements,
	stripLeadingSqlComments,
} from '../../src/core/db/sql_lexer.ts';
import { formatNumber, withoutTrailingFractionZeros } from '../../src/core/geo_services/params.ts';
import { releaseNameOf } from '../../src/core/install/client_publish.ts';
import { lockedVersion } from '../../src/core/install/dev_dependencies.ts';
import { bootRefusal, crashedBoot } from '../../src/core/install/dev_serve.ts';
import { SELINUX_TYPE_LINE } from '../../src/core/install/host/facts.ts';
import { parseUfwStatus } from '../../src/core/install/host/firewall.ts';
import { isQuotedValue } from '../../src/core/install/host/os_support.ts';
import { parseLoginDefs } from '../../src/core/install/host/production/account_facts.ts';
import {
	globParts,
	nginxLoadOrder,
} from '../../src/core/install/host/production/address_claims.ts';
import { unitValue } from '../../src/core/install/host/production/instances.ts';
import { isPinnedImage } from '../../src/core/install/host/stack/images.ts';
import { pemCertificateBlocks } from '../../src/core/install/host/tls_trust.ts';
import {
	APACHE_MODULE_LINE,
	__test as clashTest,
	namevhostMatch,
	nginxRoots,
} from '../../src/core/install/host/web/clash.ts';
import { maskCredentials } from '../../src/core/install/install_probe_failure.ts';
import { REVIEW_WRITE_COMMAND } from '../../src/core/install/install_session.ts';
import { isFqdn } from '../../src/core/install/install_validation.ts';
import { INSTANCE_PATTERN, RESERVED_INSTANCE_NAMES } from '../../src/core/install/instance_name.ts';
import { passedDetail } from '../../src/core/install/probes.ts';
import { entitySlug } from '../../src/core/install/screen_model.ts';
import {
	hasEmailShape,
	semicolonDirectiveValues,
	spacedRest,
} from '../../src/core/install/text_scan.ts';
import { isValidEmail } from '../../src/core/mailer/mailer.ts';
import { isDeactivatedKey } from '../../src/core/ontology/property_census.ts';
import {
	holdsPrivateKeyBlock,
	INSTALL_SH_REL,
	isSecretPath,
	kitConstants,
	shValue,
} from '../../src/core/publication_host/kit.ts';
import { isDnsName } from '../../src/core/publication_host/registry.ts';
import { outsideBlocks, pemBlocks } from '../../src/core/publication_host/secrets.ts';
import { isAgentMediaRelpath } from '../../src/core/publication_host/transport.ts';
import { NOT_IN_TRANSACTION } from '../../src/core/update/catalog.ts';
import {
	parseDeclaredDataTriple,
	parseDeclaredReleaseTriple,
} from '../../src/core/update/code_build_plan.ts';
import { rootExportIgnoreName } from '../../src/core/update/code_update.ts';
import { isSecretName, validateImageRegistries } from '../../src/core/update/image_registries.ts';
import { isReleaseRender } from '../../src/core/update/run/host_units.ts';
import { nameAfterTime } from '../../src/core/update/status.ts';
import { assertLinear } from '../helpers/linear_timing.ts';

/**
 * The PEM dash run, joined at runtime: a contiguous `-----BEGIN … PRIVATE KEY-----` literal in
 * this file's SOURCE is a private-key finding for the secret scanner (gitleaks), though these
 * inputs carry no key material. The VALUES the proofs time are byte-identical.
 */
const PEM_DASHES = '-'.repeat(5);

const REPO = join(import.meta.dir, '../..');

// ── the seeded generator ────────────────────────────────────────────────────

/** mulberry32: a small, fast, seeded PRNG (the same inputs on every machine). */
function seededRandom(seed: number): () => number {
	let state = seed >>> 0;
	return () => {
		state = (state + 0x6d2b79f5) >>> 0;
		let mixed = state;
		mixed = Math.imul(mixed ^ (mixed >>> 15), mixed | 1);
		mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
		return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
	};
}

/** Characters every generator mixes in: whitespace of every kind, line breaks, edges. */
const HOSTILE = [
	' ',
	'  ',
	'\t',
	'\n',
	'\r',
	'\r\n',
	'\u00a0',
	'\u2028',
	'\u2029',
	'\ufeff',
	'',
	'x',
	'_',
	'-',
];

/** `count` inputs, each a join of up to `maxParts` fragments drawn from `fragments` + HOSTILE. */
function inputs(seed: number, fragments: readonly string[], count = 2500, maxParts = 12): string[] {
	const random = seededRandom(seed);
	const pool = [...fragments, ...fragments, ...HOSTILE];
	const out: string[] = [];
	for (let index = 0; index < count; index += 1) {
		const parts = Math.floor(random() * (maxParts + 1));
		let text = '';
		for (let part = 0; part < parts; part += 1) text += pool[Math.floor(random() * pool.length)];
		out.push(text);
	}
	return out;
}

/**
 * `count` inputs built slot by slot (one option per slot, '' allowed), then
 * mutated: a HOSTILE fragment spliced in at a random place half of the time —
 * for grammars a free join would almost never complete.
 */
function structured(seed: number, slots: readonly (readonly string[])[], count = 3000): string[] {
	const random = seededRandom(seed);
	const choose = <T>(items: readonly T[]): T => items[Math.floor(random() * items.length)] as T;
	const out: string[] = [];
	for (let index = 0; index < count; index += 1) {
		let text = slots.map((options) => choose(options)).join('');
		if (random() < 0.5) {
			const at = Math.floor(random() * (text.length + 1));
			text = text.slice(0, at) + choose(HOSTILE) + text.slice(at);
		}
		out.push(text);
	}
	return out;
}

/** Assert `actual(input)` equals `oracle(input)` on every input (first difference named). */
function sameOn<T>(
	label: string,
	cases: readonly string[],
	oracle: (input: string) => T,
	actual: (input: string) => T,
): void {
	let agreed = 0;
	for (const input of cases) {
		const expected = oracle(input);
		const got = actual(input);
		if (!Object.is(expected, got))
			expect({ label, input, got }).toEqual({ label, input, got: expected });
		agreed += 1;
	}
	expect(agreed).toBe(cases.length);
	// A differential whose oracle never says yes/no both ways proves little: the
	// generator must reach more than one answer.
	expect(new Set(cases.map((input) => JSON.stringify(oracle(input) ?? null))).size).toBeGreaterThan(
		1,
	);
}

// ── timing proofs (the lint's UNPROVEN exemptions) ──────────────────────────

describe('ReDoS timing proofs — ops', () => {
	test('ReDoS proof: instance_name INSTANCE_PATTERN', () => {
		// Built from RESERVED_INSTANCE_NAMES (a runtime join): anchored, ≤ 28 characters,
		// so a long name fails at the bound — near-reserved prefixes included.
		const reserved = RESERVED_INSTANCE_NAMES[0] ?? 'acme';
		assertLinear(
			'INSTANCE_PATTERN on long near-reserved names',
			(n) => [`${reserved}${'a'.repeat(n)}`, `${'a_'.repeat(n)}!`, `${reserved}_`.repeat(n)],
			(names) => names.map((name) => INSTANCE_PATTERN.test(name)),
			1024,
		);
	});

	test('ReDoS proof: address_claims nginx include glob', () => {
		// globRegExp builds `^…$` from an include glob (host's nginx -T): `*` → `[^/]*`
		// never crosses a `/`. Real include globs hold one `*` per segment; a long
		// file name that almost matches must stay linear.
		const includes = [
			'/etc/nginx/conf.d/*.conf',
			'/etc/nginx/sites-enabled/*',
			'/etc/nginx/[a-z]*/x?.conf',
		];
		assertLinear(
			'nginxLoadOrder over long near-matching names',
			(n) => [
				`/etc/nginx/conf.d/${'a.con'.repeat(n)}x`,
				`/etc/nginx/sites-enabled/${'a'.repeat(n)}/b`,
			],
			([theirs, other]) => [
				nginxLoadOrder(theirs as string, '/etc/nginx/conf.d/zz.conf', includes),
				nginxLoadOrder(other as string, '/etc/nginx/conf.d/zz.conf', includes),
			],
			256,
		);
	});

	test('ReDoS proof: image_registries identity regexp compile', () => {
		// `new RegExp(value)` only COMPILES the operator's identity regexp (never runs it
		// here): compile cost is linear in its length.
		assertLinear(
			'validateImageRegistries with a long identity_regexp',
			(n) => ({
				schema: 1,
				signing: {
					issuer: 'https://token.actions.githubusercontent.com',
					identity_regexp: `^${'(a|b)*c?'.repeat(n)}/\\.github/workflows/image-release\\.yml@$`,
				},
				ci: {},
				registries: [],
			}),
			(raw) => validateImageRegistries(raw),
			256,
		);
	});

	test('ReDoS proof: kit install.sh path grammar', () => {
		// pathPattern / dotSegmentPattern come from the shipped install.sh (KIT_PATH_RE,
		// KIT_DOT_SEGMENT_RE): run on every kit entry path, adversarial paths included.
		const constants = kitConstants(readFileSync(join(REPO, INSTALL_SH_REL), 'utf8'));
		assertLinear(
			'kit path grammar on long hostile paths',
			(n) => [`${'a/'.repeat(n)}!`, `${'./'.repeat(n)}x`, `${'a.'.repeat(n)}/..`],
			(paths) =>
				paths.map(
					(path) => constants.pathPattern.test(path) || constants.dotSegmentPattern.test(path),
				),
			1024,
		);
	});
});

// ── differentials (retired regex = oracle) ───────────────────────────────────

const SQL_WORDS = [
	'SET',
	'set',
	'RESET',
	'DISCARD',
	'LOCAL',
	'local',
	'TRANSACTION',
	'CONSTRAINTS',
	'LOCALX',
	'search_path',
	'=',
	';',
	"'",
	'$',
	'$$',
	'(',
	'BEGIN',
	'THEN',
	'ELSE',
	'LOOP',
	'EXECUTE',
	'UPDATE t ',
	'DO ',
	'ROLLBACK',
	'START',
	'COMMIT',
	'END',
	'ABORT',
	'PREPARE',
	'WORK',
	'TO',
	'TOX',
	'SAVEPOINT',
	'RELEASE',
	'"',
	'""',
	'sp_1',
	'statement_timeout',
	'TO ',
	'DEFAULT',
	'5',
	'10.5',
	'ms',
	's',
	'min',
	'h',
	'd',
	'us',
	'REINDEX',
	'CONCURRENTLY',
	'false',
	'off',
	'0',
	'on',
	'TABLE',
	'VACUUM',
	'FULL',
	',',
	')',
	'ANALYZE',
];

describe('postgres.ts / sql_lexer.ts / catalog.ts / db_assets.ts — SQL rules', () => {
	const cases = inputs(101, SQL_WORDS, 4000, 10);

	test('isSessionStateStatement ≡ retired SESSION_STATE lookahead', () => {
		const oracle = /^(SET(?!\s+(LOCAL|TRANSACTION|CONSTRAINTS)\b)|RESET|DISCARD)\b/i;
		sameOn('session', cases, (input) => oracle.test(input), isSessionStateStatement);
	});

	test('bodyHoldsSessionStatement ≡ retired BODY_SESSION_STATE', () => {
		const oracle =
			/(?:^|[;'$(]|\b(?:BEGIN|THEN|ELSE|LOOP|EXECUTE)\b)\s*(?:SET(?!\s+(?:LOCAL|TRANSACTION|CONSTRAINTS)\b)|RESET|DISCARD)\b/i;
		sameOn('body', cases, (input) => oracle.test(input), bodyHoldsSessionStatement);
	});

	test('isTransactionControlStatement ≡ retired ROLLBACK lookahead', () => {
		const oracle =
			/^(BEGIN|START\s+TRANSACTION|COMMIT|END|ABORT|ROLLBACK(?!\s+(?:(?:WORK|TRANSACTION)\s+)?TO\b)|PREPARE\s+TRANSACTION)\b/i;
		sameOn('txn', cases, (input) => oracle.test(input), isTransactionControlStatement);
	});

	test('parseStatementTimeoutDirective ≡ retired one-piece directive regexes', () => {
		const setLocal = /^SET\s+LOCAL\s+statement_timeout\s*(?:=|\s+TO\s+)\s*([\s\S]*?)\s*;?\s*$/i;
		const other = /\b(SET|RESET)\b[\s\S]*\bstatement_timeout\b/i;
		const units: Record<string, number> = {
			us: 0.001,
			ms: 1,
			s: 1000,
			min: 60_000,
			h: 3_600_000,
			d: 86_400_000,
		};
		const value = (raw: string): number | null | 'default' => {
			if (/^DEFAULT$/i.test(raw)) return 'default';
			const parsed = /^'?\s*(\d+(?:\.\d+)?)\s*(us|ms|s|min|h|d)?\s*'?$/i.exec(raw);
			if (parsed === null) return null;
			return Math.round(Number(parsed[1]) * (units[(parsed[2] ?? 'ms').toLowerCase()] ?? 1));
		};
		const oracle = (text: string): number | null | undefined => {
			if (/set_config/i.test(text)) return null;
			if (!/statement_timeout/i.test(text)) return undefined;
			const body = stripLeadingSqlComments(text);
			const directive = setLocal.exec(body);
			if (directive === null) return other.test(body) ? null : undefined;
			const parsed = value((directive[1] ?? '').trim());
			return parsed === 'default' ? 1234 : parsed;
		};
		const timeoutCases = [
			...inputs(102, ['SET LOCAL statement_timeout', ...SQL_WORDS], 2000, 9),
			...structured(1021, [
				['', ' ', '/* c */ ', '-- c\n', 'x '],
				[
					'SET LOCAL statement_timeout',
					'set local Statement_Timeout',
					'SET statement_timeout',
					'RESET statement_timeout',
					'SET  LOCAL\tstatement_timeout',
				],
				['=', ' = ', ' TO ', 'TO', ' TO', '\tTO\n', ' ', ''],
				[
					'5',
					"'5s'",
					"' 10.5 min '",
					'DEFAULT',
					'default',
					'0',
					"'1h",
					'5 ms',
					"'2 d'",
					'',
					'x',
					'1us',
				],
				['', ';', ' ;', '; ', ';;', ' ; ', '\n', ';\n x'],
			]),
		];
		sameOn('timeout', timeoutCases, oracle, (text) => parseStatementTimeoutDirective(text, 1234));
	});

	test('savepointStatementOf ≡ retired `\\s*;?\\s*$` savepoint regexes', () => {
		const name = '(?:"((?:[^"]|"")+)"|([A-Za-z_][A-Za-z0-9_$]*))';
		const retired = [
			new RegExp(String.raw`^SAVEPOINT\s+${name}\s*;?\s*$`, 'i'),
			new RegExp(String.raw`^RELEASE\s+(?:SAVEPOINT\s+)?${name}\s*;?\s*$`, 'i'),
			new RegExp(
				String.raw`^ROLLBACK\s+(?:WORK\s+|TRANSACTION\s+)?TO\s+(?:SAVEPOINT\s+)?${name}\s*;?\s*$`,
				'i',
			),
		];
		const oracle = (text: string): string => {
			const body = stripLeadingSqlComments(text).trim();
			for (const [handler, pattern] of retired.entries()) {
				const match = pattern.exec(body);
				if (match !== null) {
					const quoted = match[1];
					return `${handler}:${quoted !== undefined ? quoted.replaceAll('""', '"') : (match[2] ?? '').toLowerCase()}`;
				}
			}
			return 'none';
		};
		const spCases = inputs(
			103,
			['SAVEPOINT ', 'RELEASE ', 'ROLLBACK TO ', 'sp', '"a""b"', ...SQL_WORDS],
			4000,
			8,
		);
		sameOn('savepoint', spCases, oracle, (text) => {
			const statement = savepointStatementOf(text);
			return statement === null ? 'none' : `${statement.handler}:${statement.name}`;
		});
	});

	test('nonTransactionalLockClass ≡ retired REINDEX option-list lookahead', () => {
		const retiredWeak = [
			/^ANALY[SZ]E\b/i,
			/^REINDEX\b(?:\s*\([^)]*\))?\s*(?:TABLE|INDEX|SCHEMA|DATABASE|SYSTEM)\s+CONCURRENTLY\b/i,
			/^REINDEX\s*\([^)]*\bCONCURRENTLY\b(?!\s+(?:false|off|0)\b)[^)]*\)/i,
			/^CREATE\s+(?:UNIQUE\s+)?INDEX\s+CONCURRENTLY\b/i,
			/^DROP\s+INDEX\s+CONCURRENTLY\b/i,
		];
		const weak = (stripped: string): boolean =>
			/^VACUUM\b/i.test(stripped)
				? !/\bFULL\b/i.test(stripped)
				: retiredWeak.some((rule) => rule.test(stripped));
		const oracle = (text: string): string => {
			const statements = sqlStatements(text, 'blank');
			if (statements === null || statements.length === 0) return 'strong';
			return statements.every(({ stripped }) => weak(stripped)) ? 'weak' : 'strong';
		};
		const lockCases = inputs(
			104,
			[
				'REINDEX (',
				'REINDEX',
				'CONCURRENTLY',
				' false',
				' off',
				' 0',
				' 01',
				', ',
				')',
				...SQL_WORDS,
			],
			4000,
			9,
		);
		sameOn('reindex', lockCases, oracle, nonTransactionalLockClass);
	});

	test('NOT_IN_TRANSACTION forms ≡ retired joined alternation', () => {
		const joined = new RegExp(
			[
				String.raw`\bCONCURRENTLY\b`,
				String.raw`^VACUUM\b`,
				String.raw`^REINDEX\s+(\([^)]*\)\s*)?(SCHEMA|DATABASE|SYSTEM)\b`,
				String.raw`^CLUSTER(\s+VERBOSE|\s*\([^)]*\))?\s*$`,
				String.raw`^ALTER\s+SYSTEM\b`,
				String.raw`^(CREATE|DROP)\s+(DATABASE|TABLESPACE)\b`,
				String.raw`^ALTER\s+DATABASE\b[\s\S]*\bSET\s+TABLESPACE\b`,
				String.raw`^(CREATE|DROP|ALTER)\s+SUBSCRIPTION\b`,
			].join('|'),
			'i',
		);
		const words = [
			'CLUSTER',
			'VERBOSE',
			'ALTER',
			'SYSTEM',
			'DATABASE',
			'TABLESPACE',
			'CREATE',
			'DROP',
			'SUBSCRIPTION',
			'SCHEMA',
			...SQL_WORDS,
		];
		sameOn(
			'not_in_tx',
			inputs(105, words, 4000, 8),
			(text) => joined.test(text),
			(text) => NOT_IN_TRANSACTION.some((form) => form.test(text)),
		);
	});

	test('indexSwapPlan ≡ retired backreference head', () => {
		const retired =
			/^CREATE\s+(UNIQUE\s+)?INDEX\s+(?:IF\s+NOT\s+EXISTS\s+)?("?)([A-Za-z_][A-Za-z0-9_]*)\2\s+ON\s/i;
		const oracle = (add: string): string => {
			const head = retired.exec(add);
			if (head === null) return 'null';
			const [matched, unique = '', quote = '', bareName = ''] = head;
			const temporary = `${quote}${bareName.slice(0, 63 - '_rebuild'.length)}_rebuild${quote}`;
			return JSON.stringify({
				build: `CREATE ${unique}INDEX ${temporary} ON ${add.slice(matched.length)}`,
				name: `${quote}${bareName}${quote}`,
				temporaryName: temporary,
			});
		};
		const words = [
			'CREATE ',
			'UNIQUE ',
			'INDEX ',
			'IF NOT EXISTS ',
			'IF ',
			'"',
			'idx_a',
			'ON ',
			'ON',
			't (a)',
			'b',
		];
		sameOn('index', inputs(106, words, 3000, 9), oracle, (add) => {
			const plan = indexSwapPlan(add);
			return plan === null ? 'null' : JSON.stringify(plan);
		});
	});
});

describe('mailer.ts / install_validation.ts — address shapes', () => {
	const cases = inputs(
		201,
		['a', '@', '.', 'b.c', 'x@y.z', '..', '@@', 'é', 'ab.', '.ab'],
		4000,
		8,
	);

	test('isValidEmail / hasEmailShape ≡ retired email regexes', () => {
		const mailerRetired = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
		const installRetired = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
		sameOn('mailer', cases, (value) => mailerRetired.test(value), isValidEmail);
		sameOn('install', cases, (value) => installRetired.test(value), hasEmailShape);
	});

	test('isFqdn ≡ retired FQDN lookahead regex', () => {
		const retired =
			/^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/;
		const words = [
			'a',
			'b1',
			'-',
			'.',
			'example',
			'com',
			'9',
			'A',
			'x'.repeat(62),
			'y'.repeat(63),
			'z'.repeat(64),
		];
		const fqdnCases = [
			...inputs(202, words, 4000, 8),
			`${'a.'.repeat(126)}co`,
			`${'a.'.repeat(127)}co`,
		];
		sameOn('fqdn', fqdnCases, (name) => retired.test(name), isFqdn);
	});
});

describe('render.ts / property_census.ts / geo params.ts / export_hierarchy.ts / backup.ts', () => {
	test('markdownLinksToText ≡ retired link replace', () => {
		const words = ['[', ']', '(', ')', 'text', 'http://x', '[a](b)', '[]', '()', '](', '[[', '))'];
		sameOn(
			'links',
			inputs(301, words, 4000, 14),
			(text) => text.replace(/\[([^\]]+)\]\([^)]+\)/g, '$1'),
			markdownLinksToText,
		);
	});

	test('isDeactivatedKey ≡ retired deactivation pattern', () => {
		const retired = /(^|_|\s)DES(_|\s|$)|_DES$|^DES_|DESACTIV|^______TEST_|9{2,}$/;
		const words = ['DES', '_', '9', '99', 'DESACTIVO', '______TEST_', 'key', 'X'];
		sameOn('census', inputs(302, words, 4000, 8), (key) => retired.test(key), isDeactivatedKey);
	});

	test('withoutTrailingFractionZeros / formatNumber ≡ retired zero trim', () => {
		const retired = (text: string) => text.replace(/(?:\.0+|(\.\d*?)0+)$/, '$1');
		sameOn(
			'fraction',
			inputs(303, ['0', '00', '.', '1', '5', '.0', 'e+21', '-'], 4000, 10),
			retired,
			withoutTrailingFractionZeros,
		);
		const random = seededRandom(304);
		for (let index = 0; index < 3000; index += 1) {
			const value = (random() - 0.5) * 10 ** Math.floor(random() * 30 - 8);
			const expected = Math.abs(value) < 1e-8 ? '0' : retired(value.toFixed(8));
			expect(formatNumber(value)).toBe(expected);
		}
	});

	test('tipoTld ≡ retired digit-suffix replace', () => {
		sameOn(
			'tld',
			inputs(305, ['es', '1', '0', '9', 'lg', 'a1b'], 3000, 8),
			(tipo) => tipo.replace(/[0-9]+$/, ''),
			tipoTld,
		);
	});

	test('isArchiveDamage / isHostBoundFailure ≡ retired lookahead alternations', () => {
		const damage =
			/could not read from input file: end of file|unexpected end of file|did not find magic string|unsupported version \((?!1\.)\d+\.\d+\)|could not find block ID|possibly corrupt|unrecognized data block type|found unexpected block ID|does not appear to be a valid archive|input file is too short|unrecognized file format|could not (?:un|de)compress data/i;
		const hostBound =
			/could not open input file|could not read from input file: (?!end of file)|unsupported version \(1\.\d+\)/i;
		const words = [
			'could not read from input file: ',
			'end of file',
			'END OF FILE',
			'end of fil',
			'unsupported version (',
			'1',
			'12',
			'0',
			'.',
			')',
			'1.',
			'could not open input file',
			'possibly corrupt',
			'Unsupported Version (',
		];
		const cases = inputs(306, words, 4000, 8);
		sameOn('damage', cases, (detail) => damage.test(detail), isArchiveDamage);
		sameOn('host', cases, (detail) => hostBound.test(detail), isHostBoundFailure);
	});
});

describe('linear_text trims at the ops call sites (screen_model, drafts, publication_hosts, systemd render, clash)', () => {
	test('trimChars / trimEndChars ≡ retired edge-run replaces', () => {
		const cases = inputs(401, ['_', '/', 'a', '__', '//', 'b_c', 'x/y'], 4000, 12);
		sameOn(
			'underscore both',
			cases,
			(text) => text.replace(/^_+|_+$/g, ''),
			(text) => trimChars(text, '_'),
		);
		sameOn(
			'underscore end',
			cases,
			(text) => text.replace(/_+$/, ''),
			(text) => trimEndChars(text, '_'),
		);
		sameOn(
			'slash both',
			cases,
			(text) => text.replace(/^\/+|\/+$/g, ''),
			(text) => trimChars(text, '/'),
		);
		sameOn(
			'slash end',
			cases,
			(text) => text.replace(/\/+$/, ''),
			(text) => trimEndChars(text, '/'),
		);
	});

	test('entitySlug ≡ retired slug pipeline', () => {
		const retired = (text: string): string => {
			const slug = text
				.normalize('NFD')
				.replace(/\p{M}+/gu, '')
				.toLowerCase()
				.replace(/[^a-z0-9]+/g, '_')
				.replace(/^_+|_+$/g, '');
			if (slug === '') return 'entity';
			return /^[a-z]/.test(slug) ? slug : `e_${slug}`;
		};
		sameOn(
			'slug',
			inputs(402, ['Museo', 'é', '1', '-', '__', 'Ñ', '.', 'a b'], 3000, 10),
			retired,
			entitySlug,
		);
	});
});

describe('update — status.ts / code_build_plan.ts / code_update.ts / image_registries.ts / host_units.ts', () => {
	test('nameAfterTime ≡ retired tar -tv name regex', () => {
		const retired = (line: string) => /\s(?:\d{2}:\d{2}|\d{4})\s+(.+)$/.exec(line)?.[1] ?? null;
		const words = [' ', '12:34', '2024', '1', '12:3', 'name', 'a b', ':', '123'];
		sameOn('tar', inputs(501, words, 4000, 10), retired, nameAfterTime);
	});

	test('parseDeclared{Data,Release}Triple ≡ retired freeze regexes', () => {
		const data = /Object\.freeze\(\[\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*,?\s*\]\)/;
		const release =
			/DEDALO_NEXT_RELEASE[\s\S]*?Object\.freeze\(\[\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*,?\s*\]\)/;
		const triple = (match: RegExpExecArray | null) =>
			match === null ? null : `${match[1]}.${match[2]}.${match[3]}`;
		const words = [
			'Object.freeze([',
			'DEDALO_NEXT_RELEASE',
			'7',
			'0',
			',',
			' ',
			']',
			')',
			'])',
			'1, 2, 3',
			'x',
		];
		const cases = inputs(502, words, 4000, 14);
		sameOn('data', cases, (text) => triple(data.exec(text)), parseDeclaredDataTriple);
		sameOn('release', cases, (text) => triple(release.exec(text)), parseDeclaredReleaseTriple);
	});

	test('rootExportIgnoreName ≡ retired export-ignore rule', () => {
		const retired = /^\/([^/\s*?[\\]+)\s+(?:.*\s)?export-ignore(?:\s|$)/;
		const words = [
			'/',
			'.claude',
			'CLAUDE.md',
			'export-ignore',
			'export-ignorex',
			'-export-ignore',
			'text',
			'*',
			'a',
		];
		sameOn(
			'gitattributes',
			inputs(503, words, 4000, 9),
			(line) => retired.exec(line)?.[1] ?? null,
			(line) => rootExportIgnoreName(line) ?? null,
		);
	});

	test('isSecretName ≡ retired GITHUB_ lookahead', () => {
		const retired = /^(?!GITHUB_)[A-Z][A-Z0-9_]*$/;
		sameOn(
			'secret',
			inputs(504, ['GITHUB_', 'GITHUB', 'DOCKER', '_', '1', 'a', 'TOKEN'], 3000, 5),
			(name) => retired.test(name),
			isSecretName,
		);
	});

	test('isReleaseRender ≡ retired escaped-template regex', () => {
		const placeholder = '@@PG_SERVICE@@';
		const unit = String.raw`postgresql(?:-\d+)?\.service`;
		const retired = (template: string, onDisk: string): boolean => {
			if (!template.includes(placeholder)) return template === onDisk;
			const escaped = template.replace(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`);
			return new RegExp(`^${escaped.replaceAll(placeholder, unit)}$`).test(onDisk);
		};
		const random = seededRandom(505);
		const pieces = [
			'After=',
			placeholder,
			'.',
			'*',
			'\n',
			'x',
			'(',
			')',
			'$',
			'\\',
			'[',
			']',
			'-',
			'1',
		];
		const fills = [
			'postgresql.service',
			'postgresql-16.service',
			'postgresql-.service',
			'postgresql',
			'postgresql-1x.service',
			'mysql.service',
			'',
		];
		for (let index = 0; index < 3000; index += 1) {
			let template = '';
			for (let part = Math.floor(random() * 8); part > 0; part -= 1)
				template += pieces[Math.floor(random() * pieces.length)];
			let onDisk = template.replaceAll(
				placeholder,
				() => fills[Math.floor(random() * fills.length)] as string,
			);
			if (random() < 0.2) onDisk += pieces[Math.floor(random() * pieces.length)];
			expect({ template, onDisk, render: isReleaseRender(template, onDisk) }).toEqual({
				template,
				onDisk,
				render: retired(template, onDisk),
			});
		}
	});
});

describe('install — probes / session / probe_failure / pem / dev_serve / client_publish / dev_dependencies / text_scan', () => {
	test('passedDetail ≡ retired `— OK` replace', () => {
		sameOn(
			'ok',
			inputs(601, ['—', 'OK', ' ', 'Bun', 'runtime 1.4.2', 'ok', '— OK'], 3000, 9),
			(line) => line.replace(/\s+—\s+OK$/, ''),
			(line) => passedDetail('zz_no_words', line),
		);
	});

	test('REVIEW_WRITE_COMMAND ≡ retired `^write\\s+(.+)$`', () => {
		const retired = /^write\s+(.+)$/;
		const words = ['write', ' ', 'a.json', '\t', 'x y'];
		sameOn(
			'write',
			inputs(602, words, 4000, 6),
			(command) => retired.exec(command)?.[1] ?? null,
			(command) => {
				const match = REVIEW_WRITE_COMMAND.exec(command);
				return match === null ? null : (match[1] ?? match[2] ?? '');
			},
		);
		sameOn(
			'spacedRest',
			inputs(603, [' ', 'a', '\t'], 3000, 6),
			(text) => /^\s+(.+)$/.exec(text)?.[1] ?? null,
			(text) => spacedRest(text, 0),
		);
	});

	test('maskCredentials ≡ retired scheme/userinfo mask', () => {
		const retired = (text: string) =>
			text
				.replace(/(\b[a-z][a-z0-9+.-]*:\/\/)[^\s/@]*@/gi, '$1***@')
				.replace(/\b(pass(?:word)?|pwd|secret|token)(\s*[=:]\s*)\S+/gi, '$1$2***');
		const words = [
			'://',
			'postgres',
			'http',
			'a.b',
			'+',
			'_x',
			'9',
			'user:pw',
			'@',
			'/',
			'Ab',
			'password=1',
			'é',
		];
		sameOn('mask', inputs(604, words, 4000, 10), retired, maskCredentials);
	});

	test('pemCertificateBlocks ≡ retired lazy PEM regex', () => {
		const words = [
			'-----BEGIN CERTIFICATE-----',
			'-----END CERTIFICATE-----',
			'MIIB',
			'\n',
			'-----BEGIN CERTIFICATE----------END CERTIFICATE-----',
		];
		sameOn(
			'pem',
			inputs(605, words, 4000, 8),
			(text) =>
				JSON.stringify(
					text.match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g) ?? [],
				),
			(text) => JSON.stringify(pemCertificateBlocks(text)),
		);
	});

	test('bootRefusal / crashedBoot ≡ retired dev-serve output regexes', () => {
		const refused = /\[boot\] REFUSED — (.+?) \(exit \d+/;
		const crashed = /^(?:error|\w*Error): (.+)$[\s\S]*?^\s+at \S/m;
		const words = [
			'[boot] REFUSED — ',
			' (exit ',
			'1',
			'reason',
			'error: ',
			'DedaloError: ',
			'Error: ',
			'XError',
			'    at ',
			'at ',
			'at x',
			'boom',
		];
		const cases = inputs(606, words, 4000, 10);
		sameOn(
			'refused',
			cases,
			(output) => JSON.stringify(refused.exec(output)?.slice(0, 2) ?? null),
			(output) => JSON.stringify(bootRefusal(output)?.slice(0, 2) ?? null),
		);
		sameOn('crashed', cases, (output) => crashed.exec(output)?.[1]?.trim() ?? null, crashedBoot);
	});

	test('releaseNameOf ≡ retired id-spliced regex (hex ids)', () => {
		const id = 'a1b2c3d4e5f60718';
		const retired = (target: string) =>
			new RegExp(`^releases/(${id}(?:-[a-z0-9]+)?)/dedalo$`).exec(target)?.[1] ?? null;
		const words = ['releases/', id, '-', 'x9', '/dedalo', '/', 'A', 'dedalo', 'releases'];
		sameOn('release', inputs(607, words, 4000, 6), retired, (target) => releaseNameOf(target, id));
	});

	test('lockedVersion ≡ retired name-spliced multiline regex', () => {
		const escapeName = (text: string) => text.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
		for (const name of ['recheck', '@biomejs/biome', 'a.b']) {
			const retired = (lock: string) =>
				new RegExp(`^\\s*"${escapeName(name)}": \\["${escapeName(name)}@([^"]+)"`, 'm').exec(
					lock,
				)?.[1] ?? null;
			const words = [
				`"${name}": ["${name}@`,
				'1.0.0',
				'"',
				'\n',
				' ',
				']',
				`"x/${name}": ["${name}@`,
				',',
			];
			sameOn(`lock ${name}`, inputs(608, words, 3000, 8), retired, (lock) =>
				lockedVersion(lock, name),
			);
		}
	});
});

describe('install host — clash / firewall / facts / os_support / images / account_facts / instances / address_claims', () => {
	test('nginxRoots / apacheRoots ≡ retired multiline `^\\s*` readers', () => {
		const nginxRetired = (body: string) =>
			[...body.matchAll(/^\s*(?:root|alias)\s+([^;\s]+)\s*;/gm)].map(
				(m) => (m[1] as string).replace(/^["']|["']$/g, '').replace(/\/+$/, '') || '/',
			);
		const apacheRetired = (text: string) => {
			const clean = text.replace(/#[^\n]*/g, '');
			return [
				...[...clean.matchAll(/^\s*DocumentRoot\s+"?([^"\s]+)"?/gim)].map((m) => m[1] as string),
				...[...clean.matchAll(/^\s*Alias\s+\S+\s+"?([^"\s]+)"?/gim)].map((m) => m[1] as string),
			].map((root) => root.replace(/\/+$/, '') || '/');
		};
		const words = [
			'root',
			'alias',
			'DocumentRoot',
			'Alias',
			'/var/www/',
			'"',
			';',
			'/',
			'#',
			'documentroot',
			'/x',
		];
		const cases = inputs(701, words, 4000, 10);
		sameOn(
			'nginx',
			cases,
			(body) => JSON.stringify(nginxRetired(body)),
			(body) => JSON.stringify(nginxRoots(body)),
		);
		sameOn(
			'apache',
			cases,
			(text) => JSON.stringify(apacheRetired(text)),
			(text) => JSON.stringify(clashTest.apacheRoots(text)),
		);
	});

	test('semicolonDirectiveValues ≡ retired `^\\s*KEYWORD\\s+([^;]+);` gm', () => {
		const words = [
			'listen',
			'server_name',
			';',
			'80',
			'a.b',
			'[::]:443',
			'default_server',
			'listener',
		];
		const cases = inputs(702, words, 4000, 10);
		for (const keyword of ['listen', 'server_name']) {
			const retired = new RegExp(String.raw`^\s*${keyword}\s+([^;]+);`, 'gm');
			sameOn(
				keyword,
				cases,
				(body) => JSON.stringify([...body.matchAll(retired)].map((m) => m[1])),
				(body) => JSON.stringify(semicolonDirectiveValues(body, keyword)),
			);
		}
	});

	test('namevhostMatch ≡ retired lazy namevhost regex', () => {
		const retired = /port (\d+) namevhost (\S+) \((.+?):\d+\)/;
		const words = [
			'port 80 namevhost a.b (',
			'/etc/x.conf',
			':1)',
			':',
			'1',
			')',
			'(',
			'port ',
			' namevhost ',
			'a',
		];
		sameOn(
			'vhost',
			inputs(703, words, 4000, 8),
			(line) => JSON.stringify(retired.exec(line)?.slice(1) ?? null),
			(line) => {
				const match = namevhostMatch(line);
				return JSON.stringify(match === null ? null : [match.port, match.name, match.file]);
			},
		);
	});

	test('parseUfwStatus ≡ retired suffix replaces', () => {
		const retired = (output: string) => {
			const active = /^Status:\s*active\b/m.test(output);
			const allowed = output
				.split('\n')
				.map((line) => line.trim().split(/\s{2,}/))
				.filter((cols) => /^ALLOW\b/.test(cols[1] ?? ''))
				// the interface comes last: `Anywhere (v6) on lo` (RDA-1583)
				.map((cols) => (cols[0] as string).replace(/\s+on\s+\S+$/, '').replace(/\s*\(v6\)$/, ''));
			return { active, allowed: [...new Set(allowed)] };
		};
		const words = [
			'80/tcp',
			' (v6)',
			'(v6)',
			' on ',
			'on',
			'eth0',
			'   ALLOW   ',
			'Anywhere',
			'Status: active',
			' ',
			'x on',
		];
		sameOn(
			'ufw',
			inputs(704, words, 4000, 10),
			(output) => JSON.stringify(retired(output)),
			(output) => {
				const { active, rules } = parseUfwStatus(output);
				return JSON.stringify({ active, allowed: [...new Set(rules.map((rule) => rule.target))] });
			},
		);
	});

	test('APACHE_MODULE_LINE / SELINUX_TYPE_LINE ≡ retired multiline `^\\s*` regexes', () => {
		const modules = /^\s*(\w+)_module/gm;
		const selinux = /^\s*SELINUXTYPE=([A-Za-z0-9_-]+)\s*$/m;
		const words = [
			'rewrite_module',
			'_module',
			'x',
			' (shared)',
			'SELINUXTYPE=',
			'targeted',
			'mls',
			'=',
			'a_b',
		];
		const cases = inputs(705, words, 4000, 10);
		sameOn(
			'modules',
			cases,
			(text) => JSON.stringify([...text.matchAll(modules)].map((m) => m[1])),
			(text) => JSON.stringify([...text.matchAll(APACHE_MODULE_LINE)].map((m) => m[1])),
		);
		sameOn(
			'selinux',
			cases,
			(text) => selinux.exec(text)?.[1] ?? null,
			(text) => SELINUX_TYPE_LINE.exec(text)?.[1] ?? null,
		);
	});

	test('isQuotedValue ≡ retired backreference', () => {
		const cases = inputs(706, ['"', "'", 'a', '\\"', 'Debian'], 4000, 6).filter(
			(value) => value.length >= 2,
		);
		sameOn('quoted', cases, (value) => /^(["']).*\1$/.test(value), isQuotedValue);
	});

	test('isPinnedImage ≡ retired latest@ lookahead', () => {
		const retired = /^[^@\s:]+:(?!latest@)[^@\s:/]+@sha256:[0-9a-f]{64}$/;
		const words = [
			'dedalo/app',
			':',
			'latest',
			'latestx',
			'7.0',
			'@sha256:',
			'a'.repeat(64),
			'0'.repeat(63),
			'/',
			'@',
		];
		sameOn('pinned', inputs(707, words, 4000, 6), (image) => retired.test(image), isPinnedImage);
	});

	test('parseLoginDefs ≡ retired key-spliced regex', () => {
		const loginDef = (text: string, key: string, fallback: number) => {
			const value = new RegExp(`^\\s*${key}\\s+(\\d+)\\s*$`, 'm').exec(text)?.[1];
			return value === undefined ? fallback : Number(value);
		};
		const words = [
			'UID_MIN',
			'UID_MAX',
			'GID_MIN',
			'GID_MAX',
			' ',
			'1000',
			'60000',
			'#',
			'x',
			'UID_MINX',
		];
		sameOn(
			'login.defs',
			inputs(708, words, 4000, 10),
			(text) => {
				const defaults = parseLoginDefs('');
				return JSON.stringify({
					uidMin: loginDef(text, 'UID_MIN', defaults.uidMin),
					uidMax: loginDef(text, 'UID_MAX', defaults.uidMax),
					gidMin: loginDef(text, 'GID_MIN', defaults.gidMin),
					gidMax: loginDef(text, 'GID_MAX', defaults.gidMax),
				});
			},
			(text) => {
				const parsed = parseLoginDefs(text);
				return JSON.stringify({
					uidMin: parsed.uidMin,
					uidMax: parsed.uidMax,
					gidMin: parsed.gidMin,
					gidMax: parsed.gidMax,
				});
			},
		);
	});

	test('unitValue ≡ retired key-spliced multiline regex', () => {
		const retired = (text: string, key: string) => {
			const values = [...text.matchAll(new RegExp(`^\\s*${key}=(.*)$`, 'gm'))].map((m) =>
				(m[1] as string).trim(),
			);
			const last = values.at(-1);
			return last === undefined || last === '' ? null : last;
		};
		const words = ['User=', 'Group=', 'ded_x', ' ', '=', 'User', '#User=y'];
		const cases = inputs(709, words, 4000, 10);
		for (const key of ['User', 'Group'])
			sameOn(
				key,
				cases,
				(text) => retired(text, key),
				(text) => unitValue(text, key),
			);
	});

	test('globParts ≡ retired class split', () => {
		const words = ['[', ']', '*', '?', 'a', '/', '[a-z]', '[]', '[!x]'];
		sameOn(
			'glob',
			inputs(710, words, 4000, 10),
			(pattern) => JSON.stringify(pattern.split(/(\[[^\]]*\])/)),
			(pattern) => JSON.stringify(globParts(pattern)),
		);
	});
});

describe('publication host — kit / secrets / registry / transport', () => {
	// the retired regex with its two widenings: key extensions in any case (C8: `SITE.KEY`,
	// `BACKUP.PFX` — the class RCY-198 closed for the code-tree lanes) and, review round 2 #7, the
	// other key containers (the credential dotfiles are isShippedSecretName's, by stem)
	test('isSecretPath ≡ retired SECRET_NAME lookahead, widened: key extensions in any case + containers', () => {
		// SEC7-188 widened the NAMES: any case, `service_token` / `credentials` copies by suffix,
		// id_dsa, and one editor (`.#`, `._`) and one swap-dot prefix before the name. The one
		// path that ships is exactly `.env.example`.
		const names =
			/(^|\/)(\.#|\._)?(\.(?=\.|service_token|credentials|id_(rsa|dsa|ecdsa|ed25519)))?(\.env(\.[^/]*)?|id_(rsa|dsa|ecdsa|ed25519)[^/]*|(service_token|credentials)([^a-z0-9/][^/]*)?)$/i;
		const shipped = /(^|\/)\.env\.example$/;
		// RDA-447 / RDA-471: a copy keeps the secret — any non-alphanumeric tail after a name, a
		// separator or a copy extension after a key extension
		const keys =
			/(^|\/)[^/]*\.(pem|key|p12|pfx|jks|keystore|jceks|ppk|kdbx)([^a-z0-9./][^/]*|\.(old|bak|backup|orig|sav|save|sw[a-z]|te?mp|copy|prev|disabled|rej|\d)[^/]*)?$/i;
		const retired = {
			test: (path: string) => !shipped.test(path) && (names.test(path) || keys.test(path)),
		};
		const words = [
			'.env',
			'.example',
			'example',
			'.',
			'/',
			'a',
			'.pem',
			'id_rsa',
			'SERVICE_TOKEN',
			'credentials',
			'x.key',
			'x.KEY',
			'.Pfx',
			'.JKS',
			'ID_RSA',
			'.ENV',
			'.npmrc',
			'.my.cnf',
			'.pgpass',
			'.Keystore',
			'x.der',
			'.my',
			'.cnf',
			'examplex',
			'.#',
			'._',
			'-old',
			'~',
			'id_dsa',
		];
		sameOn('secret', inputs(801, words, 4000, 6), (path) => retired.test(path), isSecretPath);
	});

	// The widenings (armour headers, escaped breaks/backslash in the body, PGP's `… BLOCK` label —
	// review round 2 #7) each need a `:`, a `\\` or `BLOCK`, none of which this corpus holds: on it
	// the walk is still exactly the retired regex. The widened paths: the outcome gate
	// (publication_host_shipped_secret_native) and the linear proof below.
	test('holdsPrivateKeyBlock ≡ retired PRIVATE_KEY_BLOCK (on armour without headers, escapes or BLOCK)', () => {
		const retired =
			/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----\s*[A-Za-z0-9+/=\s]{64,}-----END [A-Z0-9 ]*PRIVATE KEY-----/;
		const body = 'MIIE'.repeat(16);
		const words = [
			'-----BEGIN ',
			'RSA ',
			'PRIVATE KEY',
			'-----',
			body,
			'A'.repeat(63),
			'-----END ',
			'\n',
			'EC ',
			'-',
		];
		const cases = [
			...inputs(802, words, 1500, 9),
			...structured(8021, [
				['', 'x', `${PEM_DASHES}BEGIN RSA PRIVATE KEY${PEM_DASHES}`],
				['-----BEGIN ', '-----BEGIN', 'BEGIN '],
				['', 'RSA ', 'ENCRYPTED ', 'rsa '],
				['PRIVATE KEY', 'PRIVATE KEYS', 'PUBLIC KEY'],
				['-----', '----', '-----\n'],
				[
					body,
					`${body}\n`,
					'A'.repeat(63),
					'A'.repeat(64),
					` ${'A'.repeat(63)}`,
					`${'A'.repeat(40)}-${'A'.repeat(40)}`,
				],
				['-----END ', '-----END', '----END '],
				['', 'RSA ', 'EC '],
				['PRIVATE KEY-----', 'PRIVATE KEY----', 'PRIVATE KEY'],
			]),
		];
		sameOn('pkey', cases, (text) => retired.test(text), holdsPrivateKeyBlock);
	});

	test('holdsPrivateKeyBlock stays linear on the widened paths (headers, escapes, BLOCK)', () => {
		const begin = `${PEM_DASHES}BEGIN RSA PRIVATE KEY${PEM_DASHES}`;
		const pgp = `${PEM_DASHES}BEGIN PGP PRIVATE KEY BLOCK${PEM_DASHES}`;
		assertLinear(
			'holdsPrivateKeyBlock on near-miss headers, escaped bodies and PGP armour',
			(n) => [
				`${begin}\nX: `.repeat(n), // every header line holds the next BEGIN
				`${begin}Proc-Type: ${'a'.repeat(n)}`, // a header with no line break
				`${begin}\\n${'A\\n'.repeat(n)}`, // an escaped body with no END
				`${pgp}\nVersion: 1\n\n${'A'.repeat(n)}-----END PGP PRIVATE KEY`, // an END one short
				`${begin}${'H:\n'.repeat(n)}`, // more headers than the bound
			],
			(texts) => texts.map((text) => holdsPrivateKeyBlock(text)),
			512,
		);
	});

	test('shValue ≡ retired name-spliced multiline regex', () => {
		const retired = (text: string, name: string) => {
			const match = new RegExp(`^${name}=(?:'([^']*)'|(\\S+))$`, 'm').exec(text);
			return match === null ? 'throws' : (match[1] ?? match[2] ?? '');
		};
		const actual = (text: string, name: string) => {
			try {
				return shValue(text, name);
			} catch {
				return 'throws';
			}
		};
		const words = ['KIT_PATH_RE=', "'", 'a b', 'x', '\n', ' ', 'KIT_PATH_RE', '=', "''"];
		sameOn(
			'sh',
			inputs(803, words, 4000, 9),
			(text) => retired(text, 'KIT_PATH_RE'),
			(text) => actual(text, 'KIT_PATH_RE'),
		);
	});

	test('pemBlocks / outsideBlocks ≡ retired backreference PEM_BLOCK', () => {
		const retired =
			/-----BEGIN ([A-Z0-9 ]+)-----\r?\n[A-Za-z0-9+/=\r\n]+?-----END \1-----(?:\r?\n|$)/g;
		const words = [
			'-----BEGIN CERTIFICATE-----\n',
			`${PEM_DASHES}BEGIN PRIVATE KEY${PEM_DASHES}\r\n`,
			'MIIB',
			'\n',
			'-----END CERTIFICATE-----',
			'-----END PRIVATE KEY-----',
			'\r',
			'-----BEGIN -----\n',
			'x',
		];
		sameOn(
			'blocks',
			inputs(804, words, 4000, 8),
			(pem) =>
				JSON.stringify({
					blocks: [...pem.matchAll(retired)].map((m) => [m[0], m[1]]),
					outside: pem.replace(retired, ''),
				}),
			(pem) => {
				const blocks = pemBlocks(pem);
				return JSON.stringify({
					blocks: blocks.map((block) => [block.text, block.label]),
					outside: outsideBlocks(pem, blocks),
				});
			},
		);
	});

	test('isDnsName ≡ retired DNS_NAME lookahead regex', () => {
		const retired =
			/^(?=.{1,253}$)[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*$/;
		const words = ['a', 'B', '-', '.', '1', 'x'.repeat(62), 'y'.repeat(63), 'z'.repeat(64)];
		sameOn(
			'dns',
			[...inputs(805, words, 4000, 8), `${'a.'.repeat(126)}b`, `${'a.'.repeat(127)}b`],
			(host) => retired.test(host),
			isDnsName,
		);
	});

	test('isAgentMediaRelpath ≡ retired MEDIA_PUT_PATH lookaheads', () => {
		const range = '\\u0000-\\u001f\\u007f';
		const segment = `[^/\\\\${range}]+`;
		const retired = new RegExp(
			`^(?!.{1025})(?!(?:.*\\/)?\\.{1,2}(?:\\/|$))${segment}(?:\\/${segment})*$`,
			'su',
		);
		const words = [
			'a',
			'/',
			'.',
			'..',
			'\\',
			'\u0001',
			'\u007f',
			'é',
			'😀',
			'\ud800',
			'x'.repeat(500),
		];
		sameOn(
			'media',
			inputs(806, words, 4000, 8),
			(path) => retired.test(path) && Buffer.byteLength(path, 'utf8') <= 1024,
			isAgentMediaRelpath,
		);
	});
});
