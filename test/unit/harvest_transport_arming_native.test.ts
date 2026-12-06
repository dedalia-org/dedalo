/**
 * THE HARVEST TRANSPORT OVERRIDE IS A TEST'S — AT RUN TIME (engineering/OUTBOUND_SPEC.md §3;
 * src/core/harvest/transport_arming.ts).
 *
 * The harvesting door's deps can carry fields that replace the SSRF-pinned connect (`hop`, a
 * scripted site; `pinned`, a scripted resolver / socket). The door honours one only when BOTH
 * the process-environment key `DEDALO_TEST_HARVEST_TRANSPORT=true` is set AND the call runs in
 * a test seam's scope (`withHarvestTransportArmedForTests`, opened by the tools'
 * `with*SeamForTests`, `runWithGeoServiceSeams` and the door's own gates). Otherwise it refuses,
 * typed and loud, before anything is sent. This OUTCOME is the invariant; the source census
 * (numisdata_acquisition_seam_scope_native) is defence in depth. OUTCOMES:
 *  A1 on both entries, deps carrying `hop` or `pinned` are refused unless BOTH halves hold
 *     (key set outside a scope; key unset in a scope) — the hop, resolver and socket untouched;
 *  A2 both halves: the scripted site answers;
 *  A3 clock-only deps are no override (the request reaches the door's own host rule);
 *  A4 the door reads its deps ONCE: a getter that answers undefined to the check and a hop
 *     afterwards never reaches the hop;
 *  A5 the key in the CONFIGURATION FILE arms nothing (process environment only);
 *  A6 the override list is DERIVED from the door's own deps type: `InteractiveDeps`' extends
 *     chain walked in the AST (a member written on HarvestDeps / InteractiveDeps itself counts),
 *     every field classified, FollowDeps' = transport, the rest clock;
 *  A7 PRODUCTION CALLERS HAND THE DOOR NO OVERRIDE, run for real and unarmed: map_tile's
 *     relayDeps() is exactly `return interactiveSeamDeps()` (pinned from its AST, planted
 *     variants refused), and that, outside a geo seams scope, carries none; each tool's harvest
 *     accessor outside its seam is undefined;
 *  A8 only the test seams open the arming scope: the binder list ssrf_one_guard_tripwire's
 *     import-graph census pins (every route followed) is exactly the four seams — the spelling
 *     here is only its positive control.
 *
 * SITUATION: none — nothing is written, no socket is opened (every transport is a spy, every
 * unarmed real call is refused by the host allowlist before any lookup).
 */

import { afterEach, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { parse } from '@babel/parser';
import {
	privateFileValue,
	processEnvValue,
	readEnv,
	withPrivateFileValueForTests,
} from '../../src/config/env.ts';
import {
	geoServiceSeams,
	interactiveSeamDeps,
	runWithGeoServiceSeams,
} from '../../src/core/geo_services/geo_seams.ts';
import {
	type HarvestDeps,
	harvestFetch,
	type InteractiveDeps,
	interactiveFetch,
} from '../../src/core/harvest/harvest.ts';
import {
	DEPS_FIELD_ROLE,
	TRANSPORT_OVERRIDES,
	withHarvestTransportArmedForTests,
} from '../../src/core/harvest/transport_arming.ts';
import { runWithJobSignal } from '../../src/core/media/job_scope.ts';
import type { PinnedHopRequest, PinnedHopResponse } from '../../src/core/security/ssrf_guard.ts';
import { bibliographyHarvestDeps } from '../../tools/tool_bibliography_acquisition/server/lib/domain/targets.ts';
import { rdfHarvestDeps } from '../../tools/tool_import_rdf/server/rdf_seam.ts';
import { acquisitionHarvestDeps } from '../../tools/tool_numisdata_acquisition/server/lib/domain/targets.ts';
import {
	HARVEST_ARMING_BINDERS,
	HARVEST_ARMING_MODULE,
} from '../helpers/harvest_arming_openers.ts';
import { REPO_ROOT, writePathSourceFiles } from '../helpers/write_path_corpus.ts';

/** The test seam that arms a transport override (src/config/catalog/security.ts). */
const KEY = 'DEDALO_TEST_HARVEST_TRANSPORT';
const ARMED_BY_PRELOAD = processEnvValue(KEY);

afterEach(() => {
	process.env[KEY] = ARMED_BY_PRELOAD;
});

function unsetKey(): void {
	delete process.env[KEY];
}

/** Records every transport touch: the scripted site, the resolver, the socket. */
function spies() {
	const touched: string[] = [];
	const hop = async (request: PinnedHopRequest): Promise<PinnedHopResponse> => {
		touched.push(`hop ${request.url.toString()}`);
		const headers = new Headers({ 'content-type': 'image/png' });
		const bytes = new TextEncoder().encode('ok');
		return { status: 200, headers, location: null, truncated: false, bytes, bodySkipped: false };
	};
	const pinned = {
		lookup: async (host: string) => {
			touched.push(`lookup ${host}`);
			return [{ address: '93.184.216.34', family: 4 }];
		},
		fetch: async (url: string) => {
			touched.push(`socket ${url}`);
			return new Response('ok', { headers: { 'content-type': 'image/png' } });
		},
	} as unknown as HarvestDeps['pinned'];
	return { touched, hop, pinned };
}

const TILE = 'https://tiles.test/t/1.png';
/** A host off the allowlist: the door's own rule refuses it BEFORE any lookup. */
const OFF_LIST = ['other.test'];
/** An allowlisted loopback literal: past every door rule up to the hop, refused by the guard. */
const LOOPBACK_HOST = '127.0.0.1';
const LOOPBACK = `https://${LOOPBACK_HOST}/t/1.png`;

function harvest(deps: HarvestDeps, hosts = ['tiles.test'], url = TILE) {
	return harvestFetch({ url, hosts }, deps);
}

function interactive(deps: InteractiveDeps, hosts = ['tiles.test'], url = TILE) {
	return runWithJobSignal(new AbortController().signal, () =>
		interactiveFetch(
			{
				url,
				hosts,
				mediaTypes: ['image/png'],
				addressFrom: 'registry',
				holder: 'user:arming',
			},
			deps,
		),
	);
}

async function outcome(promise: Promise<unknown>): Promise<{ code: string; message: string }> {
	const result = (await promise.then(
		() => ({ code: 'resolved', message: '' }),
		(failure: unknown) => failure,
	)) as { code?: string; message?: string };
	return { code: result.code ?? String(result), message: result.message ?? '' };
}

/** A phrase of the arming refusal's message (transport_arming.ts checkedDeps). */
const ARMING = 'honoured only inside a test seam';

const MAP_TILE = 'src/core/api/map_tile.ts';

function readSource(file: string): string {
	return readFileSync(join(REPO_ROOT, file), 'utf8');
}

type AstStatement = ReturnType<typeof parse>['program']['body'][number];

function programOf(source: string): AstStatement[] {
	return parse(source, { sourceType: 'module', plugins: ['typescript'] }).program.body;
}

/** The top-level interface `name` in `body`, exported or not. */
function interfaceNamed(body: AstStatement[], name: string) {
	for (const statement of body) {
		const node = statement.type === 'ExportNamedDeclaration' ? statement.declaration : statement;
		if (node?.type === 'TSInterfaceDeclaration' && node.id.name === name) return node;
	}
	return null;
}

/** The file an `import { name } from '…'` in `file` points at, or `file` itself. */
function fileDeclaring(file: string, body: AstStatement[], name: string): string {
	for (const statement of body) {
		if (statement.type !== 'ImportDeclaration') continue;
		if (!statement.specifiers.some((specifier) => specifier.local.name === name)) continue;
		return join(dirname(file), statement.source.value);
	}
	return file;
}

/**
 * Every field of interface `name` (declared in `file`) → the interfaces that declare it, walking
 * its `extends` chain through the imports, read from the AST. A member that is not a plain named
 * property is kept as `<kind>` so it can never be classified by accident.
 */
function depsFields(
	file: string,
	name: string,
	read: (file: string) => string = readSource,
): Map<string, Set<string>> {
	const body = programOf(read(file));
	const node = interfaceNamed(body, name);
	if (node === null) throw new Error(`${file}: no interface ${name}`);
	const fields = new Map<string, Set<string>>();
	const declare = (field: string, from: string) =>
		fields.set(field, new Set([...(fields.get(field) ?? []), from]));
	for (const parent of node.extends ?? []) {
		const parentName = parent.expression.type === 'Identifier' ? parent.expression.name : '<?>';
		for (const [field, from] of depsFields(
			fileDeclaring(file, body, parentName),
			parentName,
			read,
		)) {
			for (const origin of from) declare(field, origin);
		}
	}
	for (const member of node.body.body) {
		const key =
			member.type === 'TSPropertySignature' && member.key.type === 'Identifier'
				? member.key.name
				: `<${member.type}>`;
		declare(key, name);
	}
	return fields;
}

/**
 * map_tile's relay hands the door exactly what geo_seams' `interactiveSeamDeps()` answers: ONE
 * top-level `function relayDeps` whose body is `return interactiveSeamDeps();` (no argument, no
 * other statement), the helper imported under its own name from geo_seams.ts.
 */
function relayDepsProblems(source: string): string[] {
	const body = programOf(source);
	const problems: string[] = [];
	const imported = body.some(
		(statement) =>
			statement.type === 'ImportDeclaration' &&
			statement.source.value === '../geo_services/geo_seams.ts' &&
			statement.specifiers.some(
				(specifier) =>
					specifier.type === 'ImportSpecifier' &&
					specifier.local.name === 'interactiveSeamDeps' &&
					specifier.imported.type === 'Identifier' &&
					specifier.imported.name === 'interactiveSeamDeps',
			),
	);
	if (!imported)
		problems.push('interactiveSeamDeps is not imported, by its own name, from geo_seams.ts');
	const relays = body.filter(
		(statement) => statement.type === 'FunctionDeclaration' && statement.id?.name === 'relayDeps',
	);
	if (relays.length !== 1) problems.push(`${relays.length} top-level function relayDeps, not 1`);
	const relay = relays[0];
	const only = relay?.type === 'FunctionDeclaration' ? relay.body.body : [];
	const returned =
		only.length === 1 && only[0]?.type === 'ReturnStatement' ? only[0].argument : null;
	const exact =
		returned?.type === 'CallExpression' &&
		returned.callee.type === 'Identifier' &&
		returned.callee.name === 'interactiveSeamDeps' &&
		returned.arguments.length === 0;
	if (!exact) problems.push('relayDeps() is not exactly `return interactiveSeamDeps();`');
	return problems;
}

const ENTRIES = [
	['harvestFetch', harvest],
	['interactiveFetch', interactive],
] as const;

describe('the harvesting door honours a transport override only inside an armed test seam', () => {
	test('the suite sets the process-environment half for every run', () => {
		expect(ARMED_BY_PRELOAD).toBe('true');
	});

	for (const [entry, call] of ENTRIES) {
		test(`A1 ${entry}: hop or pinned refused unless BOTH halves hold — nothing touched`, async () => {
			for (const field of ['hop', 'pinned'] as const) {
				const transport = spies();
				const deps = { [field]: transport[field] } as HarvestDeps;
				// key set, NO scope: a production path inside the suite
				const noScope = await outcome(call(deps));
				expect(`${field}: ${noScope.code}`).toBe(`${field}: internal.invariant`);
				expect(noScope.message).toContain(`deps.${field}`);
				// a scope, key UNSET: a seam opened on an installation
				unsetKey();
				const noKey = await outcome(withHarvestTransportArmedForTests(() => call(deps)));
				expect(`${field}: ${noKey.code}`).toBe(`${field}: internal.invariant`);
				expect(noKey.message).toContain(ARMING);
				process.env[KEY] = ARMED_BY_PRELOAD;
				expect(transport.touched).toEqual([]);
			}
		});

		test(`A2 ${entry}: both halves — the scripted site answers`, async () => {
			const { touched, hop } = spies();
			const answer = await withHarvestTransportArmedForTests(() =>
				call({ hop, now: () => 1_000_000, sleep: async () => {} }),
			);
			expect(answer.ok).toBe(true);
			expect(touched).toContain(`hop ${TILE}`);
		});

		test(`A3 ${entry}: clock-only deps are no override`, async () => {
			unsetKey();
			const failure = await outcome(
				call({ now: () => 1_000_000, sleep: async () => {}, setTimer: () => {} }, OFF_LIST),
			);
			expect(failure.code).not.toBe('resolved');
			expect(failure.message).not.toContain(ARMING);
		});

		test(`A4 ${entry}: the door reads its deps once — a late hop behind a getter never runs`, async () => {
			const { touched, hop } = spies();
			let reads = 0;
			const shifty = {
				now: () => 1_000_000,
				get hop() {
					reads += 1;
					return reads === 1 ? undefined : hop;
				},
			} as unknown as HarvestDeps;
			// an allowed LOOPBACK literal: the request gets as far as its hop, where the real
			// primitive's guard refuses the address before any socket — a second read of deps.hop
			// would have sent it to the scripted site instead
			const failure = await outcome(call(shifty, [LOOPBACK_HOST], LOOPBACK));
			expect(failure.code).not.toBe('resolved');
			expect(failure.message).not.toContain(ARMING);
			expect(reads).toBe(1);
			expect(touched).toEqual([]);
		});
	}

	test('A5 the key in the configuration file arms nothing — process environment only', async () => {
		const { touched, hop } = spies();
		unsetKey();
		const before = privateFileValue(KEY);
		await withPrivateFileValueForTests(KEY, 'true', async () => {
			expect(readEnv(KEY)).toBe('true'); // the file half answers…
			const failure = await outcome(withHarvestTransportArmedForTests(() => harvest({ hop })));
			expect(failure.code).toBe('internal.invariant'); // …and arms nothing
			expect(failure.message).toContain(ARMING);
			expect(touched).toEqual([]);
		});
		// the process-wide file mirror is left exactly as it was (no residue for later files)
		expect(privateFileValue(KEY)).toBe(before);
	});

	test('A6 the override list is derived from the door’s own deps type, its extends chain walked', () => {
		const fields = depsFields('src/core/harvest/harvest.ts', 'InteractiveDeps');
		const harvestOnly = depsFields('src/core/harvest/harvest.ts', 'HarvestDeps');
		// FLOOR: the walk reached the three interfaces the type extends today
		expect([...new Set([...fields.values()].flatMap((from) => [...from]))].sort()).toEqual([
			'FollowDeps',
			'LimiterDeps',
			'PacingDeps',
		]);
		expect([...harvestOnly.keys()].every((field) => fields.has(field))).toBe(true);
		// exhaustive: every field of the door's type is classified, and nothing else is
		expect(Object.keys(DEPS_FIELD_ROLE).sort()).toEqual([...fields.keys()].sort());
		for (const [field, from] of fields) {
			// a transport field is FollowDeps' and nobody else's: a clock interface sharing its name
			// would blur which one the door honours
			const role = from.has('FollowDeps') ? (from.size === 1 ? 'transport' : 'ambiguous') : 'clock';
			expect(`${field}: ${DEPS_FIELD_ROLE[field as keyof typeof DEPS_FIELD_ROLE]}`).toBe(
				`${field}: ${role}`,
			);
		}
		const transport = Object.entries(DEPS_FIELD_ROLE).filter(([, role]) => role === 'transport');
		expect([...TRANSPORT_OVERRIDES].sort()).toEqual(transport.map(([field]) => field).sort());
		expect(TRANSPORT_OVERRIDES.length).toBeGreaterThanOrEqual(2); // hop, pinned
		// planted: a member written on HarvestDeps / InteractiveDeps ITSELF is seen too
		const harvestTs = readFileSync(join(REPO_ROOT, 'src/core/harvest/harvest.ts'), 'utf8');
		for (const [from, to] of [
			[
				'interface HarvestDeps extends FollowDeps, PacingDeps {}',
				'interface HarvestDeps extends FollowDeps, PacingDeps { readonly fetch?: typeof fetch }',
			],
			[
				'interface InteractiveDeps extends HarvestDeps, LimiterDeps {}',
				'interface InteractiveDeps extends HarvestDeps, LimiterDeps { readonly socket?: unknown }',
			],
		] as const) {
			expect(harvestTs).toContain(from);
			const planted = depsFields('src/core/harvest/harvest.ts', 'InteractiveDeps', (file) =>
				file === 'src/core/harvest/harvest.ts' ? harvestTs.replace(from, to) : readSource(file),
			);
			expect(planted.size).toBe(fields.size + 1);
		}
	});

	test('A7 production callers hand the door no override, run for real and unarmed', () => {
		unsetKey();
		// map_tile's relay: relayDeps() is EXACTLY `return interactiveSeamDeps()` (its AST)…
		expect(relayDepsProblems(readSource(MAP_TILE))).toEqual([]);
		// …and that, run for real outside any geo seams scope, carries no override
		expect(geoServiceSeams()).toEqual({});
		const relay = interactiveSeamDeps();
		const carried = Object.keys(relay).filter((field) => TRANSPORT_OVERRIDES.includes(field));
		expect(carried).toEqual([]);
		// …inside a geo seams scope it does carry one (the floor: this leg can see an override)
		const { pinned } = spies();
		const scoped = runWithGeoServiceSeams(pinned as object, () => interactiveSeamDeps());
		expect(Object.keys(scoped)).toContain('pinned');
		// planted: a relay that builds its own deps, adds a statement, or renames another
		// function to the helper's name is refused
		const real = readSource(MAP_TILE);
		for (const [what, from, to] of [
			['an inline body', 'return interactiveSeamDeps();', 'return { pinned: geoServiceSeams() };'],
			[
				'a second statement',
				'return interactiveSeamDeps();',
				'const d = interactiveSeamDeps();\n\treturn { ...d, hop: undefined };',
			],
			['an argument', 'return interactiveSeamDeps();', 'return interactiveSeamDeps(1);'],
			['a spread result', 'return interactiveSeamDeps();', 'return { ...interactiveSeamDeps() };'],
			[
				'a renamed import',
				'{ geoServiceSeams, interactiveSeamDeps }',
				'{ geoServiceSeams as interactiveSeamDeps }',
			],
		] as const) {
			expect(real, what).toContain(from);
			expect(relayDepsProblems(real.replace(from, to)), what).not.toEqual([]);
		}
		// each tool's harvest accessor outside its seam
		expect(acquisitionHarvestDeps()).toBeUndefined();
		expect(bibliographyHarvestDeps()).toBeUndefined();
		expect(rdfHarvestDeps()).toBeUndefined();
	});

	test('A8 only the test seams open the arming scope (the binders ssrf_one_guard pins, by route)', () => {
		// the ONE list the import-graph census holds every route to (ssrf_one_guard_tripwire)
		expect([...HARVEST_ARMING_BINDERS].sort()).toEqual([
			'src/core/geo_services/geo_seams.ts',
			'tools/tool_bibliography_acquisition/server/lib/domain/targets.ts',
			'tools/tool_import_rdf/server/rdf_seam.ts',
			'tools/tool_numisdata_acquisition/server/lib/domain/targets.ts',
		]);
		// positive control (a floor, not the census): those, and the module, spell the opener
		const corpus = writePathSourceFiles();
		expect(corpus.length).toBeGreaterThan(500); // FLOOR: the walk read src/, tools/, scripts/
		const naming = corpus
			.filter((file) => /\bwithHarvestTransportArmedForTests\b/.test(readSource(file)))
			.sort();
		expect(naming).toEqual([...HARVEST_ARMING_BINDERS, HARVEST_ARMING_MODULE].sort());
	});
});
