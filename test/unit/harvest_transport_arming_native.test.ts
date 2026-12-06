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
 *  A6 the override list is DERIVED: FollowDeps' fields are the transport overrides, and every
 *     PacingDeps / LimiterDeps field is a named clock field (read from their AST);
 *  A7 PRODUCTION CALLERS HAND THE DOOR NO OVERRIDE, run for real and unarmed: the map tile
 *     relay's deps (`interactiveSeamDeps()`, which map_tile's relayDeps() returns) outside a geo
 *     seams scope carry none, and a door call with them fails on the door's own rules, never on
 *     the arming; each tool's harvest accessor outside its seam is undefined;
 *  A8 only the test seams open the arming scope (the production files naming it, exactly).
 *
 * SITUATION: none — nothing is written, no socket is opened (every transport is a spy, every
 * unarmed real call is refused by the host allowlist before any lookup).
 */

import { afterEach, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from '@babel/parser';
import { adoptRenamedEnvValue, processEnvValue, readEnv } from '../../src/config/env.ts';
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
		adoptRenamedEnvValue(KEY, 'true');
		try {
			expect(readEnv(KEY)).toBe('true'); // the file half answers…
			const failure = await outcome(withHarvestTransportArmedForTests(() => harvest({ hop })));
			expect(failure.code).toBe('internal.invariant'); // …and arms nothing
			expect(failure.message).toContain(ARMING);
			expect(touched).toEqual([]);
		} finally {
			adoptRenamedEnvValue(KEY, 'false');
		}
	});

	test('A6 the override list is derived: FollowDeps = transport, Pacing/Limiter = clock', () => {
		const fieldsOf = (file: string, name: string): string[] => {
			const program = parse(readFileSync(join(REPO_ROOT, file), 'utf8'), {
				sourceType: 'module',
				plugins: ['typescript'],
			}).program;
			for (const statement of program.body) {
				const node =
					statement.type === 'ExportNamedDeclaration' ? statement.declaration : statement;
				if (node?.type !== 'TSInterfaceDeclaration' || node.id.name !== name) continue;
				return node.body.body.map((member) =>
					member.type === 'TSPropertySignature' && member.key.type === 'Identifier'
						? member.key.name
						: `<${member.type}>`,
				);
			}
			throw new Error(`${file}: no interface ${name}`);
		};
		const transport = fieldsOf('src/core/harvest/follow.ts', 'FollowDeps');
		const clock = [
			...fieldsOf('src/core/harvest/pacing.ts', 'PacingDeps'),
			...fieldsOf('src/core/harvest/origin_limiter.ts', 'LimiterDeps'),
		];
		expect(transport.length).toBeGreaterThanOrEqual(2); // FLOOR: hop, pinned
		expect([...TRANSPORT_OVERRIDES].sort()).toEqual([...transport].sort());
		const roles = Object.entries(DEPS_FIELD_ROLE);
		const clockRoles = roles.filter(([, role]) => role === 'clock').map(([field]) => field);
		expect(clockRoles.sort()).toEqual([...new Set(clock)].sort());
		expect(roles.length).toBe(new Set([...transport, ...clock]).size);
	});

	test('A7 production callers hand the door no override, run for real and unarmed', async () => {
		unsetKey();
		// map_tile's relay (relayDeps() = interactiveSeamDeps()), outside any geo seams scope
		expect(geoServiceSeams()).toEqual({});
		const relay = interactiveSeamDeps();
		const carried = Object.keys(relay).filter((field) => TRANSPORT_OVERRIDES.includes(field));
		expect(carried).toEqual([]);
		const relayed = await outcome(interactive(relay, OFF_LIST));
		expect(relayed.code).not.toBe('resolved');
		expect(relayed.message).not.toContain(ARMING);
		// …inside a geo seams scope it does carry one (the floor: this leg can see an override)
		const { pinned } = spies();
		const scoped = runWithGeoServiceSeams(pinned as object, () => interactiveSeamDeps());
		expect(Object.keys(scoped)).toContain('pinned');
		// each tool's harvest accessor outside its seam
		expect(acquisitionHarvestDeps()).toBeUndefined();
		expect(bibliographyHarvestDeps()).toBeUndefined();
		expect(rdfHarvestDeps()).toBeUndefined();
	});

	test('A8 only the test seams open the arming scope', () => {
		const naming = writePathSourceFiles()
			.filter((file) =>
				/\bwithHarvestTransportArmedForTests\b/.test(readFileSync(join(REPO_ROOT, file), 'utf8')),
			)
			.sort();
		expect(naming).toEqual([
			'src/core/geo_services/geo_seams.ts',
			'src/core/harvest/transport_arming.ts',
			'tools/tool_bibliography_acquisition/server/lib/domain/targets.ts',
			'tools/tool_import_rdf/server/rdf_seam.ts',
			'tools/tool_numisdata_acquisition/server/lib/domain/targets.ts',
		]);
	});
});
