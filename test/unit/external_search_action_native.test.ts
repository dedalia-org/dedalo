/**
 * external_search_action_native — the two decisions `dd_external_api::search`
 * makes BEFORE anything leaves this installation.
 *
 *  1. `hydrateExternalSearchDdos` (extracted from `resolveExternalSearchTarget`
 *     2026-08-08, CRAP item 3.8): given the external ddos the target decision
 *     found, which ones RENDER, which `context` echo names their columns, and
 *     — the byte-level one — WHICH remote fields, IN WHICH ORDER, go on the
 *     `field[]=` query this engine sends to a live third party. Order and
 *     dedup here are wire form, not tidiness.
 *  2. The action's ARGUMENT VALIDATION: what the client may say, what it is
 *     refused for, and in which order existence and permission are decided.
 *
 * Credless and DB-light by construction: the hydration half injects its
 * fields_map reader, so no ontology is touched; the action half only needs
 * `test65`/`test61` (a node OF test65 — RCX-228 checks the pair) to EXIST (they are in the suite database) and never reaches
 * an outbound socket — this DB has no resolvable external target, so every
 * resolved call lands in the bad_config envelope, which is itself one of the
 * asserted cases.
 *
 * The SOURCE-TEXT half of this file is the anti-revert gate for the
 * extraction: the inline loop must be GONE from `resolveExternalSearchTarget`,
 * not merely duplicated beside it (the extraction-without-rewire trap).
 */
// Migrated to the generic `test` TLD 2026-08-19: every case here is pure (the fields_map
// loader is injected), so the tipos are coordinates only — they now name the phase-2
// clones of the external section and its display fields (test7342 / test7344-test7347)
// and generic `test` nodes for the portal caller and its own ddo
// (src/core/test_data/test_tld_tipo_map.json).

import { beforeEach, describe, expect, spyOn, test } from 'bun:test';
import type { ApiRequestContext } from '../../src/core/api/handler_context.ts';
import {
	type ExternalSearchDdoRef,
	externalApiActions,
	hydrateExternalSearchDdos,
} from '../../src/core/api/handlers/dd_external_api.ts';
import type { Rqo } from '../../src/core/concepts/rqo.ts';
import { SCALAR_BOUNDS } from '../../src/core/concepts/scalar_bounds.ts';
import { toErrorEnvelope } from '../../src/core/errors/convert.ts';
import {
	getPermissions,
	type Principal,
	SUPERUSER_ID,
} from '../../src/core/security/permissions.ts';
import type { FieldsMapEntry } from '../../src/external/api/index.ts';
import { resetExternalLogDedupForTests } from '../../src/external/errors.ts';
import { zenon } from '../../src/external/services/zenon.ts';
import { refusalOf } from '../helpers/refusal.ts';

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

/** A ddo reference in the shape `selectExternalSearchTarget` emits. */
function ddoRef(tipo: string, section: string | null): ExternalSearchDdoRef {
	return { tipo, section, ddo: { tipo, section_tipo: section, label: `echo:${tipo}` } };
}

/** Only `local === 'dato'` rows carry a remote field (remoteFieldsOf). */
function dato(...remote: string[]): FieldsMapEntry[] {
	return remote.map((field) => ({ local: 'dato', remote: field }));
}

/** A loader built from a plain table, recording exactly what it was asked. */
function loaderFrom(
	table: Record<string, FieldsMapEntry[]>,
): ((tipo: string) => Promise<readonly FieldsMapEntry[]>) & { asked: string[] } {
	const asked: string[] = [];
	const load = async (tipo: string): Promise<readonly FieldsMapEntry[]> => {
		asked.push(tipo);
		return table[tipo] ?? [];
	};
	return Object.assign(load, { asked });
}

// ---------------------------------------------------------------------------
// hydrateExternalSearchDdos — the wire order
// ---------------------------------------------------------------------------

describe('hydrateExternalSearchDdos — which ddos render and which fields go out', () => {
	test('ddos declared on another section are excluded', async () => {
		const load = loaderFrom({
			test7344: dato('id'),
			test6231: dato('title'), // a portal ddo on the CALLER's own section
			other9: dato('authors'),
		});
		const { ddos, context, remoteFields } = await hydrateExternalSearchDdos(
			'test6155',
			'test7342',
			[ddoRef('test6231', 'test6100'), ddoRef('test7344', 'test7342'), ddoRef('other9', 'other1')],
			load,
			zenon,
		);
		expect(ddos.map((entry) => entry.tipo)).toEqual(['test7344']);
		// The off-section ddos are not even READ: hydration must never fetch a
		// node it is going to discard (this is the portal case that broke the
		// first cut of the action).
		expect(load.asked).toEqual(['test7344']);
		expect(context).toHaveLength(1);
		expect((context[0] as { tipo: string }).tipo).toBe('test7344');
		expect(remoteFields).toEqual(['id']);
	});

	/**
	 * THE HIGHEST-VALUE ASSERTION IN THIS FILE. `remoteFields` is the
	 * `field[]=` byte order this installation sends to a live third party. It
	 * keeps DECLARATION ORDER across ddos and dedupes on first sight — a sort,
	 * a `[...new Set(...)]` round trip that reorders, or a per-ddo reset all
	 * change the outbound request. Exact array equality, never membership.
	 */
	test('remoteFields keeps declaration order and dedupes across ddos', async () => {
		const load = loaderFrom({
			test7344: dato('id', 'title'),
			test7345: dato('title', 'authors'),
			test7346: dato('id'),
		});
		const { remoteFields, ddos } = await hydrateExternalSearchDdos(
			'test61',
			'test7342',
			[
				ddoRef('test7344', 'test7342'),
				ddoRef('test7345', 'test7342'),
				ddoRef('test7346', 'test7342'),
			],
			load,
			zenon,
		);
		expect(remoteFields).toEqual(['id', 'title', 'authors']);
		// The dedup is on the FIELD list only — every ddo still renders, including
		// the one whose only field was already requested.
		expect(ddos.map((entry) => entry.tipo)).toEqual(['test7344', 'test7345', 'test7346']);
	});

	test('a dotted / indexed remote path contributes only its HEAD, once', async () => {
		const { remoteFields } = await hydrateExternalSearchDdos(
			'test61',
			'test7342',
			[ddoRef('test7344', 'test7342'), ddoRef('test7345', 'test7342')],
			loaderFrom({
				test7344: dato('authors[0].name', 'publicationDates'),
				test7345: dato('authors.primary'),
			}),
			zenon,
		);
		expect(remoteFields).toEqual(['authors', 'publicationDates']);
	});

	test('a non-dato fields_map row asks the service for nothing', async () => {
		const { ddos, remoteFields } = await hydrateExternalSearchDdos(
			'test61',
			'test7342',
			[ddoRef('test7344', 'test7342'), ddoRef('test7345', 'test7342')],
			loaderFrom({
				test7344: [{ local: 'label', remote: 'title' }],
				test7345: dato('id'),
			}),
			zenon,
		);
		// The ddo still RENDERS (its map is non-empty) — it just adds no field.
		expect(ddos.map((entry) => entry.tipo)).toEqual(['test7344', 'test7345']);
		expect(remoteFields).toEqual(['id']);
	});

	/**
	 * If `ddos` is filtered and `context` is not, the client renders every value
	 * under the wrong column header — a silent, plausible-looking wrong answer.
	 * The pairing is positional, so it is asserted positionally.
	 */
	test('a ddo with an EMPTY fields_map is skipped and context stays index-paired', async () => {
		const { ddos, context, remoteFields } = await hydrateExternalSearchDdos(
			'test61',
			'test7342',
			[
				ddoRef('test7344', 'test7342'),
				ddoRef('test7343', 'test7342'), // configured, but maps nothing
				ddoRef('test7346', 'test7342'),
			],
			loaderFrom({ test7344: dato('id'), test7343: [], test7346: dato('authors') }),
			zenon,
		);
		expect(ddos.map((entry) => entry.tipo)).toEqual(['test7344', 'test7346']);
		expect(context).toHaveLength(ddos.length);
		for (const [index, ddo] of ddos.entries()) {
			expect((context[index] as { tipo: string }).tipo).toBe(ddo.tipo);
		}
		// The echo is the DDO OBJECT the target decision carried, not a rebuild.
		expect(context[0]).toEqual({
			tipo: 'test7344',
			section_tipo: 'test7342',
			label: 'echo:test7344',
		});
		expect(remoteFields).toEqual(['id', 'authors']);
	});

	test('the fieldsMap on each ddo is the LOADED one, verbatim', async () => {
		const map = dato('id', 'title');
		const { ddos } = await hydrateExternalSearchDdos(
			'test61',
			'test7342',
			[ddoRef('test7344', 'test7342')],
			loaderFrom({ test7344: map }),
			zenon,
		);
		expect(ddos[0]?.fieldsMap).toBe(map);
	});

	test('all fields_maps empty → a loud refusal naming the caller', async () => {
		const refusal = await refusalOf(
			hydrateExternalSearchDdos(
				'test61',
				'test7342',
				[ddoRef('test7344', 'test7342'), ddoRef('test7345', 'test7342')],
				loaderFrom({}),
				zenon,
			),
		);
		expect(refusal.code).toBe('external.bad_config');
		expect(refusal.message).toMatch(/component test61 .*no external field with a fields_map/);
	});

	test('no ddo on the target section at all → the same refusal, never an empty search', async () => {
		const refusal = await refusalOf(
			hydrateExternalSearchDdos(
				'test6155',
				'test7342',
				[ddoRef('test6231', 'test6100')],
				loaderFrom({ test6231: dato('title') }),
				zenon,
			),
		);
		expect(refusal.code).toBe('external.bad_config');
		expect(refusal.message).toBe(
			'component test6155 external config shows no external field with a fields_map',
		);
	});

	test('an empty ddo list refuses rather than searching for nothing', async () => {
		const refusal = await refusalOf(
			hydrateExternalSearchDdos('test61', 'test7342', [], loaderFrom({}), zenon),
		);
		expect(refusal.code).toBe('external.bad_config');
		expect(refusal.message).toMatch(/no external field with a fields_map/);
	});
});

// ---------------------------------------------------------------------------
// hydrateExternalSearchDdos — a name the ADAPTER refuses (rule 4, 2026-09-24)
// ---------------------------------------------------------------------------

/** Every log line the three console sinks received while `run` ran. */
async function capturedLog(run: () => Promise<unknown>): Promise<string[]> {
	const lines: string[] = [];
	const collect = (...args: unknown[]) => {
		lines.push(args.map((arg) => (arg instanceof Error ? arg.message : String(arg))).join(' '));
	};
	const spies = [
		spyOn(console, 'error').mockImplementation(collect),
		spyOn(console, 'warn').mockImplementation(collect),
		spyOn(console, 'info').mockImplementation(collect),
	];
	try {
		await run();
	} finally {
		for (const spy of spies) spy.mockRestore();
	}
	return lines;
}

describe('hydrateExternalSearchDdos — a remote field name the adapter refuses', () => {
	beforeEach(() => {
		resetExternalLogDedupForTests();
	});

	/**
	 * THE PARTIAL-SEARCH RULE. Zenon splices field names into the URL and takes
	 * bare identifiers only; `buildSearchRequest` refuses the WHOLE request on one
	 * `dc:title`. So the refused name must never reach `remoteFields`, and every
	 * other column must still be asked for — in declaration order, unchanged.
	 */
	test('the refused name is left out of the wire; the rest keep declaration order', async () => {
		const { remoteFields, ddos, context } = await hydrateExternalSearchDdos(
			'test61',
			'test7342',
			[
				ddoRef('test7344', 'test7342'),
				ddoRef('test7345', 'test7342'),
				ddoRef('test7346', 'test7342'),
			],
			loaderFrom({
				test7344: dato('id'),
				test7345: dato('dc:title', 'title'),
				test7346: dato('authors'),
			}),
			zenon,
		);
		// 'title' (the flagged ddo's ACCEPTED name) still travels — the record path's
		// rule: a name is left out, never a component's whole map.
		expect(remoteFields).toEqual(['id', 'title', 'authors']);
		// The flagged ddo still RENDERS (its column says misconfigured) and the
		// context stays index-paired.
		expect(ddos.map((ddo) => ddo.tipo)).toEqual(['test7344', 'test7345', 'test7346']);
		expect(context.map((entry) => (entry as { tipo: string }).tipo)).toEqual([
			'test7344',
			'test7345',
			'test7346',
		]);
		expect(ddos.map((ddo) => ddo.refusedFields ?? null)).toEqual([null, ['dc:title'], null]);
	});

	test('the refused component is logged ONCE, naming its tipo and the name (deduped)', async () => {
		const run = () =>
			hydrateExternalSearchDdos(
				'test61',
				'test7342',
				[ddoRef('test7344', 'test7342'), ddoRef('test7345', 'test7342')],
				loaderFrom({ test7344: dato('id'), test7345: dato('dc:title') }),
				zenon,
			);
		const lines = await capturedLog(async () => {
			await run();
			await run(); // a second keystroke: the door dedups, no second line
		});
		const reported = lines.filter((line) => line.includes("'dc:title'"));
		expect(reported).toHaveLength(1);
		expect(reported[0]).toContain('test7345');
		expect(reported[0]).toContain('bad_config');
	});

	test('with no refused name nothing is flagged and nothing is logged (byte-stable)', async () => {
		let result: Awaited<ReturnType<typeof hydrateExternalSearchDdos>> | undefined;
		const lines = await capturedLog(async () => {
			result = await hydrateExternalSearchDdos(
				'test61',
				'test7342',
				[ddoRef('test7344', 'test7342'), ddoRef('test7345', 'test7342')],
				loaderFrom({ test7344: dato('id', 'title'), test7345: dato('authors') }),
				zenon,
			);
		});
		expect(result?.remoteFields).toEqual(['id', 'title', 'authors']);
		expect(result?.ddos.every((ddo) => ddo.refusedFields === undefined)).toBe(true);
		expect(lines.filter((line) => line.includes('refuses'))).toEqual([]);
	});

	test('every ddo refused → a loud refusal naming the caller, never a search for nothing', async () => {
		const refusal = await refusalOf(
			hydrateExternalSearchDdos(
				'test61',
				'test7342',
				[ddoRef('test7344', 'test7342'), ddoRef('test7345', 'test7342')],
				loaderFrom({ test7344: dato('dc:title'), test7345: dato('publication-dates') }),
				zenon,
			),
		);
		expect(refusal.code).toBe('external.bad_config');
		expect(refusal.message).toMatch(
			/component test61 .*no external field the zenon service accepts/,
		);
	});
});

// ---------------------------------------------------------------------------
// The rewire — the inline loop is GONE, not duplicated
// ---------------------------------------------------------------------------

const HANDLER_PATH = `${import.meta.dir}/../../src/core/api/handlers/dd_external_api.ts`;

describe('resolveExternalSearchTarget CALLS the extraction — no inline twin', () => {
	test('the hydration loop no longer lives inside resolveExternalSearchTarget', async () => {
		const source = await Bun.file(HANDLER_PATH).text();
		const start = source.indexOf('export async function resolveExternalSearchTarget');
		expect(start).toBeGreaterThan(-1);
		const end = source.indexOf('\nexport ', start + 1);
		expect(end).toBeGreaterThan(start);
		const body = source.slice(start, end);

		// (a) it calls the extraction…
		expect(body).toContain('await hydrateExternalSearchDdos(');
		// (b) …and the moved code is gone from it: no second loop over the ddos,
		// no second wire-order/dedup implementation, no second refusal.
		for (const removed of [
			'for (const entry of externalDdos)',
			'remoteFieldsOf',
			'const seen = new Set<string>()',
			'no external field with a fields_map',
		]) {
			expect(body.includes(removed), `resolveExternalSearchTarget still inlines '${removed}'`).toBe(
				false,
			);
		}
		// (c) exactly ONE implementation of the wire order exists in the module.
		expect(source.split('remoteFieldsOf(').length - 1).toBe(1);
	});

	test('the injected loader still reads the ddo NODE (never the request)', async () => {
		const source = await Bun.file(HANDLER_PATH).text();
		// The sibling gate in external_search_native.test.ts asserts the same
		// property on the call shape; kept here too because THIS file is what a
		// future edit of the extraction would touch.
		expect(source).toContain('parseFieldsMap(nodeProperties?.fields_map');
		expect(/getPropertiesByTipo\(\s*(\w+\.)?tipo\s*\)/.test(source)).toBe(true);
	});
});

// ---------------------------------------------------------------------------
// externalApiActions.search — argument validation (cases 1-5)
// ---------------------------------------------------------------------------

const NON_ADMIN = { userId: 987654, isGlobalAdmin: false, isDeveloper: false };
const SUPERUSER = { userId: SUPERUSER_ID, isGlobalAdmin: true, isDeveloper: true };

function contextFor(principal: typeof NON_ADMIN): ApiRequestContext {
	return {
		requestId: 'external-search-action-test',
		clientIp: '127.0.0.1',
		session: null,
		csrfCandidate: null,
		principal,
	};
}

async function search(
	rqo: Record<string, unknown>,
	principal: typeof NON_ADMIN = SUPERUSER,
): Promise<{ status: number; body: Record<string, unknown> }> {
	const handler = externalApiActions.search;
	if (handler === undefined) throw new Error('dd_external_api has no search action');
	// The handler THROWS to refuse; the dispatch catch is the converter door —
	// mirrored here so the pinned status/code are the wire's.
	try {
		const result = await handler(rqo as unknown as Rqo, contextFor(principal));
		return { status: result.status, body: result.body as Record<string, unknown> };
	} catch (error) {
		const converted = toErrorEnvelope(error, { requestId: 'external-search-action-test' });
		return { status: converted.status, body: converted.body as Record<string, unknown> };
	}
}

/** `error.code` of a refusal body. */
function codeOf(body: Record<string, unknown>): string | undefined {
	return (body.error as { code?: string } | undefined)?.code;
}

describe('search refuses a caller it cannot identify', () => {
	test.each([
		['no source at all', {}],
		['tipo only', { source: { tipo: 'test61' } }],
		['section_tipo only', { source: { section_tipo: 'test3' } }],
		['a non-string tipo', { source: { tipo: 42, section_tipo: 'test3' } }],
		['an empty tipo', { source: { tipo: '', section_tipo: 'test3' } }],
	])('%s → 400', async (_name, rqo) => {
		const { status, body } = await search(rqo);
		expect(status).toBe(400);
		expect(codeOf(body)).toBe('request.invalid_source');
	});
});

describe('existence is decided BEFORE permission', () => {
	/**
	 * A 403 on an unknown tipo would answer "does this node exist?" to anyone
	 * who can call the action — the 400 is the non-disclosing answer, and the
	 * order (getNode, then getPermissions) is what produces it.
	 */
	test('an unknown source tipo → 400, not 403', async () => {
		const { status, body } = await search(
			{ source: { tipo: 'no_such_component_999', section_tipo: 'test3' }, options: { q: 'x' } },
			NON_ADMIN,
		);
		expect(status).toBe(400);
		// the SAME code as a missing source: the tipo's existence is not disclosed
		expect(codeOf(body)).toBe('request.invalid_source');
		// the tipo is LOG-ONLY (coordinates): outside the debug block it never reaches the wire
		const { debug: _debug, ...wireError } = body.error as Record<string, unknown>;
		expect(JSON.stringify(wireError)).not.toContain('no_such_component_999');
	});

	test('a known component the actor cannot read → 403', async () => {
		const { status, body } = await search(
			{ source: { tipo: 'test61', section_tipo: 'test65' }, options: { q: 'x' } },
			NON_ADMIN,
		);
		expect(status).toBe(403);
		expect(codeOf(body)).toBe('perm.denied');
	});

	/**
	 * The control that keeps the 403 above from being vacuous: the SAME request
	 * from an authorized actor gets past the permission gate (and then lands in
	 * the configuration envelope, this database having no resolvable external
	 * target for test61 — asserted as its own case below).
	 */
	test('the superuser control: the same request passes the gate', async () => {
		const { status } = await search(
			{ source: { tipo: 'test61', section_tipo: 'test65' }, options: { q: 'x' } },
			SUPERUSER,
		);
		expect(status).toBe(200);
	});
});

describe('RCX-228: the caller component must BELONG to the named section (a rule-granted section is no bypass)', () => {
	// E1 (owner ruling 2026-12-11): dd655's rule grant is CONTAINED to its own
	// elements — the foreign tipo answers 0 at the grant too; the membership check
	// below is the second wall, judged on its own.
	test('precondition: dd655 (temp presets) answers its rule grant for its OWN elements only (E1)', async () => {
		expect(await getPermissions(NON_ADMIN as Principal, 'dd655', 'dd624')).toBeGreaterThanOrEqual(
			1,
		);
		expect(await getPermissions(NON_ADMIN as Principal, 'dd655', 'test61')).toBe(0);
		expect(await getPermissions(NON_ADMIN as Principal, 'test65', 'test61')).toBe(0);
	});

	test('test61 named under dd655 → 400 invalid_source (the unknown-tipo answer), for a reader and the superuser alike', async () => {
		for (const principal of [NON_ADMIN, SUPERUSER]) {
			const { status, body } = await search(
				{ source: { tipo: 'test61', section_tipo: 'dd655' }, options: { q: 'x' } },
				principal,
			);
			expect(status).toBe(400);
			expect(codeOf(body)).toBe('request.invalid_source');
		}
		// control: its own section passes the membership check (then the 200 config envelope)
		const { status } = await search(
			{ source: { tipo: 'test61', section_tipo: 'test65' }, options: { q: 'x' } },
			SUPERUSER,
		);
		expect(status).toBe(200);
	});
});

describe('RCX-227: the search terms are bounded (count and total length), refused never cut', () => {
	test.each([
		[
			'too many terms',
			{ terms: Array.from({ length: SCALAR_BOUNDS.searchTerms + 1 }, () => 'a') },
			`terms must hold at most ${SCALAR_BOUNDS.searchTerms} terms`,
		],
		[
			'too long in all',
			{ terms: ['a'.repeat(SCALAR_BOUNDS.searchQ), 'b'] },
			`the search terms must hold at most ${SCALAR_BOUNDS.searchQ} characters in all`,
		],
		[
			'one q too long',
			{ q: 'q'.repeat(SCALAR_BOUNDS.searchQ + 1) },
			`the search terms must hold at most ${SCALAR_BOUNDS.searchQ} characters in all`,
		],
	])('%s → 400 invalid_options', async (_name, options, message) => {
		const { status, body } = await search({
			source: { tipo: 'test61', section_tipo: 'test65' },
			options,
		});
		expect(status).toBe(400);
		expect(codeOf(body)).toBe('request.invalid_options');
		expect((body.error as { message: string }).message).toBe(message);
	});

	test('control: exactly at both bounds passes (into the config envelope)', async () => {
		const terms = Array.from({ length: SCALAR_BOUNDS.searchTerms }, () => 'a');
		terms[0] = 'a'.repeat(SCALAR_BOUNDS.searchQ - (SCALAR_BOUNDS.searchTerms - 1));
		const { status } = await search({
			source: { tipo: 'test61', section_tipo: 'test65' },
			options: { terms },
		});
		expect(status).toBe(200);
	});
});

describe('an unreadable paging value is REFUSED, never quietly defaulted', () => {
	test.each([
		['limit', 'twenty', 'limit must be an integer'],
		['offset', 'x', 'offset must be an integer'],
		['limit', 1.5, 'limit must be an integer'],
		['offset', null as unknown as number, null],
		['limit', 0, 'limit must be positive'],
		['limit', -1, 'limit must be positive'],
		['offset', -1, 'offset must not be negative'],
	])('%s: %p', async (key, value, msg) => {
		const { status, body } = await search({
			source: { tipo: 'test61', section_tipo: 'test65' },
			options: { q: 'x', [key]: value },
		});
		if (msg === null) {
			// null is "absent", the same as undefined — it must NOT be refused.
			expect(status).toBe(200);
			return;
		}
		expect(status).toBe(400);
		// request.invalid_options is public-disclosure: the sentence names the field
		expect(codeOf(body)).toBe('request.invalid_options');
		expect((body.error as { message: string }).message).toBe(msg);
	});

	test('a numeric STRING and an absent value both pass', async () => {
		for (const options of [{ q: 'x', limit: '20', offset: '0' }, { q: 'x' }]) {
			const { status } = await search({
				source: { tipo: 'test61', section_tipo: 'test65' },
				options,
			});
			expect(status).toBe(200); // past validation, into the config envelope
		}
	});
});

describe('an unresolvable target is DEGRADATION: ok:true + a coded notice a search box can act on', () => {
	/**
	 * NOT a 4xx and NOT ok:false: the request was well-formed and authorized;
	 * the SOURCE is what is degraded (ERRORS_SPEC §3 — external degradation is
	 * `ok:true + notices[]`). `data_manager.request` discards a non-ok body, so
	 * everything the server said about WHY would be replaced by the generic
	 * network error this action exists to remove (WC-2026-08-06-external-search-request).
	 */
	test('bad_config → 200, ok:true, empty data, notice external.bad_config + a source_status the client can localize', async () => {
		const { status, body } = await search({
			source: { tipo: 'test61', section_tipo: 'test65' },
			options: { q: 'burnett' },
		});
		expect(status).toBe(200);
		expect(body.ok).toBe(true);
		expect(body.data).toEqual({ context: [], data: [] });
		const notices = body.notices as { code: string; details?: { service?: string } }[];
		expect(notices.map((notice) => notice.code)).toEqual(['external.bad_config']);
		expect(notices[0]?.details?.service).toBe('unknown');
		const sourceStatus = body.source_status as {
			state: string;
			label_key: string;
			service: string;
		};
		expect(sourceStatus.state).toBe('misconfigured');
		// The browser gets a CATALOG KEY, never prose — and the key must exist.
		const master = (await Bun.file(
			`${import.meta.dir}/../../src/core/labels/master.json`,
		).json()) as Record<string, unknown>;
		expect(Object.keys(master)).toContain(sourceStatus.label_key);
	});
});
