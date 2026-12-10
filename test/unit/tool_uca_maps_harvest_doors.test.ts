/**
 * tool_uca_maps — its fetches from other sites (a WMS GetCapabilities, a Pleiades place,
 * the Pleiades dumps, the Pelagios layers) go through `harvestFetch` (engineering/OUTBOUND_SPEC.md
 * §2-3), here against a SCRIPTED site: no network, no wait. Pinned is the tool's half (host policy,
 * redirect, robots.txt, non-2xx, oversized body), not the door (`harvest_door_native.test.ts`).
 * Robots verdicts and the pace are process-wide: cleared around every test.
 */

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { DedaloError } from '../../src/core/errors/index.ts';
import type { HarvestDeps } from '../../src/core/harvest/harvest.ts';
import { clearPacingForTests } from '../../src/core/harvest/pacing.ts';
import type { ToolActionContext } from '../../src/core/tools/module.ts';
import {
	PELAGIOS_DATASETS,
	PELAGIOS_LAYER_MAX_BYTES,
	PELAGIOS_LAYER_SHA256,
	PLEIADES_DUMP_MAX_BYTES,
	PLEIADES_DUMP_MAX_EXPANDED_BYTES,
	pelagiosLayerUrl,
	readDump as readDumpUnseamed,
	readPelagiosLayer as readPelagiosLayerUnseamed,
} from '../../tools/tool_uca_maps/gazetteers/provision.ts';
import { getPleiadesPlace as getPleiadesPlaceUnseamed } from '../../tools/tool_uca_maps/server/roman_empire.ts';
import { getWmsLayers as getWmsLayersUnseamed } from '../../tools/tool_uca_maps/server/wms.ts';
import { contextOf, dataOf, failureOf } from './fixtures/tool_uca_maps/helpers.ts';
import {
	onSite,
	resetHarvestState,
	type ScriptedRoute,
	scriptedSite,
} from './fixtures/tool_uca_maps/scripted_site.ts';

const readDump = (url: string, deps: HarvestDeps) => onSite(deps, () => readDumpUnseamed(url));
const readPelagiosLayer = (dataset: string, deps: HarvestDeps, hashes?: Record<string, string>) =>
	onSite(deps, () => readPelagiosLayerUnseamed(dataset, hashes));
const getPleiadesPlace = (ctx: ToolActionContext, deps: HarvestDeps) =>
	onSite(deps, () => getPleiadesPlaceUnseamed(ctx));
const getWmsLayers = (ctx: ToolActionContext, deps: HarvestDeps) =>
	onSite(deps, () => getWmsLayersUnseamed(ctx));

/** These doors never ask `acceptBody`; an oversized body is refused by the primitive. */
const cappedSite = (routes: Record<string, ScriptedRoute>) =>
	scriptedSite(routes, { bodyCap: true });

beforeEach(resetHarvestState);
afterEach(resetHarvestState);

const CAPABILITIES = '<WMS_Capabilities version="1.3.0"><Capability/></WMS_Capabilities>';

describe('tool_uca_maps get_wms_layers — through harvestFetch', () => {
	test('a redirect is followed, and the base returned is where the service landed', async () => {
		const site = cappedSite({
			'http://wms.example/geoserver/wms?service=WMS&request=GetCapabilities': {
				status: 301,
				location: 'https://wms.example/geoserver/ows?service=WMS&request=GetCapabilities',
			},
			'https://wms.example/geoserver/ows?service=WMS&request=GetCapabilities': {
				status: 200,
				body: CAPABILITIES,
			},
		});
		const data = dataOf(
			await getWmsLayers(contextOf({ url: 'http://wms.example/geoserver/wms' }), site.deps),
		);
		expect(data).toEqual({ url: 'https://wms.example/geoserver/ows', xml: CAPABILITIES });
	});

	test("the site's robots.txt is obeyed: a disallowed path is never requested", async () => {
		const capabilities = 'https://wms.example/wms?service=WMS&request=GetCapabilities';
		const site = cappedSite({
			'https://wms.example/robots.txt': { status: 200, body: 'User-agent: *\nDisallow: /wms\n' },
			[capabilities]: { status: 200, body: CAPABILITIES },
		});
		const error = await failureOf(
			getWmsLayers(contextOf({ url: 'https://wms.example/wms' }), site.deps),
		);
		expect(error.code).toBe('harvest.robots_disallowed');
		expect(site.sent).toContain('https://wms.example/robots.txt');
		expect(site.sent).not.toContain(capabilities);
	});

	test('a non-2xx answer is the source unavailable, keyed, naming the status in the log', async () => {
		const site = cappedSite({
			'https://wms.example/wms?service=WMS&request=GetCapabilities': { status: 404 },
		});
		const error = await failureOf(
			getWmsLayers(contextOf({ url: 'https://wms.example/wms' }), site.deps),
		);
		expect(error.code).toBe('tool.source_unavailable');
		expect(error.details).toEqual({ reason_key: 'wms_server_unavailable' });
		expect(error.message).toContain('HTTP 404');
	});
	// the negative control of the tool's catch: only an ADDRESS refusal becomes
	// "unreachable"; any other failure of the door leaves exactly as it came
	test('a refusal that is not about the address, or any other failure, is not rewritten', async () => {
		const site = cappedSite({
			'https://wms.example/wms?service=WMS&request=GetCapabilities': {
				status: 301,
				location: 'ftp://wms.example/wms',
			},
		});
		const refused = await failureOf(
			getWmsLayers(contextOf({ url: 'https://wms.example/wms' }), site.deps),
		);
		expect(refused.code).toBe('harvest.refused');
		expect(refused.details).toMatchObject({ reason: 'protocol' });

		// robots.txt still answers; only the capabilities request fails
		const capabilities = 'https://wms.example/other?service=WMS&request=GetCapabilities';
		const down = new DedaloError('external.timeout', { message: 'slow' });
		const reached: string[] = [];
		const failing: HarvestDeps = {
			...site.deps,
			hop: async (request) => {
				reached.push(request.url.toString());
				if (request.url.toString() === capabilities) throw down;
				return (site.deps.hop as NonNullable<HarvestDeps['hop']>)(request);
			},
		};
		const error = await failureOf(
			getWmsLayers(contextOf({ url: 'https://wms.example/other' }), failing),
		);
		expect(reached).toContain(capabilities);
		expect(error).toBe(down);
	});
});

describe('tool_uca_maps get_pleiades_place — through harvestFetch, Pleiades over https only', () => {
	const PLACE = 'https://pleiades.stoa.org/places/423025/json';

	test('a place document comes back parsed', async () => {
		const place = {
			type: 'FeatureCollection',
			id: '423025',
			title: 'Saguntum',
			features: [
				{
					type: 'Feature',
					properties: { title: 'Saguntum', location_precision: 'precise' },
					geometry: { type: 'Point', coordinates: [-0.2726, 39.6766] },
				},
			],
		};
		const site = cappedSite({ [PLACE]: { status: 200, body: JSON.stringify(place) } });
		const data = dataOf(await getPleiadesPlace(contextOf({ id: '423025' }), site.deps));
		expect(data).toEqual({ place });
		expect(site.sent).toContain(PLACE);
	});

	test.each([
		['off Pleiades', 302, 'https://elsewhere.example/places/423025/json'],
		['down to http', 301, 'http://pleiades.stoa.org/places/423025/json'],
	])('a redirect %s is refused, never followed', async (_case, status, location) => {
		const site = cappedSite({ [PLACE]: { status, location } });
		const error = await failureOf(getPleiadesPlace(contextOf({ id: '423025' }), site.deps));
		expect(error.code).toBe('harvest.refused');
		expect(site.sent).not.toContain(location);
	});

	test("Pleiades' robots.txt is obeyed: a disallowed place is never requested", async () => {
		const site = cappedSite({
			'https://pleiades.stoa.org/robots.txt': {
				status: 200,
				body: 'User-agent: *\nDisallow: /places\n',
			},
			[PLACE]: { status: 200, body: '{"features":[]}' },
		});
		const error = await failureOf(getPleiadesPlace(contextOf({ id: '423025' }), site.deps));
		expect(error.code).toBe('harvest.robots_disallowed');
		expect(site.sent).not.toContain(PLACE);
	});

	test('a non-2xx answer (an id its own index named) is the source unavailable, keyed', async () => {
		const site = cappedSite({ 'https://pleiades.stoa.org/places/1/json': { status: 404 } });
		const error = await failureOf(getPleiadesPlace(contextOf({ id: '1' }), site.deps));
		expect(error.code).toBe('tool.source_unavailable');
		expect(error.details).toEqual({ reason_key: 'gazetteer_service_unavailable' });
	});

	test('a 200 that is not a place document is refused', async () => {
		for (const body of ['not json', '{}']) {
			const site = cappedSite({ [PLACE]: { status: 200, body } });
			const error = await failureOf(getPleiadesPlace(contextOf({ id: '423025' }), site.deps));
			expect(error.code).toBe('tool.source_unavailable');
			expect(error.details).toEqual({ reason_key: 'gazetteer_service_unavailable' });
			clearPacingForTests();
		}
	});
});

describe('tool_uca_maps provision.ts — the Pleiades dumps, capped', () => {
	const DUMP = 'https://atlantides.org/downloads/pleiades/dumps/pleiades-places-latest.csv.gz';

	test('a dump is read under the declared ceiling and its [title, id] pairs extracted', async () => {
		const csv = 'title,path\nSaguntum,/places/265849\n"Carthago Nova, Hispania",/places/265968\n';
		const site = cappedSite({ [DUMP]: { status: 200, body: Bun.gzipSync(csv) } });
		expect(await readDump(DUMP, site.deps)).toEqual([
			['Saguntum', '265849'],
			['Carthago Nova, Hispania', '265968'],
		]);
		expect(site.ceilings.get(DUMP)).toBe(PLEIADES_DUMP_MAX_BYTES);
	});

	test('the names dump points at its place through the pid column', async () => {
		const NAMES = 'https://atlantides.org/downloads/pleiades/dumps/pleiades-names-latest.csv.gz';
		const csv = 'title,pid\nArse,/places/265849\n';
		const site = cappedSite({ [NAMES]: { status: 200, body: Bun.gzipSync(csv) } });
		expect(await readDump(NAMES, site.deps)).toEqual([['Arse', '265849']]);
	});

	test('a dump past the byte ceiling is refused, not read into memory', async () => {
		const site = cappedSite({
			[DUMP]: { status: 200, body: new Uint8Array(PLEIADES_DUMP_MAX_BYTES + 1) },
		});
		const error = await failureOf(readDump(DUMP, site.deps));
		expect(error.code).toBe('harvest.too_large');
	});

	test('a dump that expands past its ceiling is refused, not decompressed whole', async () => {
		// concatenated gzip members: ~270 KB on the wire, 257 MiB once expanded
		const member = Bun.gzipSync(new Uint8Array(1024 * 1024));
		const members = PLEIADES_DUMP_MAX_EXPANDED_BYTES / (1024 * 1024) + 1;
		const bomb = new Uint8Array(member.byteLength * members);
		for (let i = 0; i < members; i++) bomb.set(member, i * member.byteLength);
		expect(bomb.byteLength).toBeLessThan(PLEIADES_DUMP_MAX_BYTES);

		const site = cappedSite({ [DUMP]: { status: 200, body: bomb } });
		const error = await failureOf(readDump(DUMP, site.deps));
		expect(error.code).toBe('harvest.too_large');
		expect(error.details).toEqual({
			site: 'https://atlantides.org',
			max_bytes: PLEIADES_DUMP_MAX_EXPANDED_BYTES,
		});
	});

	test('a dump that expands past the download ceiling but within its own is read', async () => {
		// 65 MiB once expanded: refused if the expansion were capped at the 64 MiB download ceiling
		const padding = `${' '.repeat(1023)}\n`.repeat(65 * 1024);
		const csv = `title,path\nSaguntum,/places/265849\n${padding}`;
		expect(csv.length).toBeGreaterThan(PLEIADES_DUMP_MAX_BYTES);
		const site = cappedSite({ [DUMP]: { status: 200, body: Bun.gzipSync(csv) } });
		expect(await readDump(DUMP, site.deps)).toEqual([['Saguntum', '265849']]);
	});

	test("Pleiades' robots.txt is obeyed for the dumps too", async () => {
		const site = cappedSite({
			'https://atlantides.org/robots.txt': {
				status: 200,
				body: 'User-agent: *\nDisallow: /downloads\n',
			},
			[DUMP]: { status: 200, body: Bun.gzipSync('title,path\n') },
		});
		const error = await failureOf(readDump(DUMP, site.deps));
		expect(error.code).toBe('harvest.robots_disallowed');
		expect(site.sent).not.toContain(DUMP);
	});

	test('a dump that does not answer 2xx is a plain failure', async () => {
		const site = cappedSite({ [DUMP]: { status: 500 } });
		const error = await failureOf(readDump(DUMP, site.deps));
		expect(error.code).toBe('tool.action_failed');
	});

	test('a dump anywhere but Pleiades over https is refused before any request', async () => {
		for (const url of [
			'https://mirror.example/pleiades.csv.gz',
			'http://atlantides.org/downloads/pleiades/dumps/pleiades-places-latest.csv.gz',
		]) {
			const site = cappedSite({});
			const error = await failureOf(readDump(url, site.deps));
			expect(error.code).toBe('harvest.refused');
			expect(site.sent.some((sent) => sent === url)).toBe(false);
		}
	});
});

describe('tool_uca_maps provision.ts — the Pelagios layers, pinned by hash', () => {
	const LAYER = pelagiosLayerUrl('provinces');
	const BODY = '{"type":"FeatureCollection","features":[]}';
	const sha256 = (text: string) => new Bun.CryptoHasher('sha256').update(text).digest('hex');

	test('every layer comes from one commit of its source, each with its own hash', () => {
		for (const dataset of PELAGIOS_DATASETS) {
			expect(pelagiosLayerUrl(dataset)).toBe(
				`https://raw.githubusercontent.com/klokantech/roman-empire/78008b33fc96123c1833df030966fccd9fdbe429/data/${dataset}.geojson`,
			);
			expect(PELAGIOS_LAYER_SHA256[dataset]).toMatch(/^[0-9a-f]{64}$/);
		}
		expect(new Set(Object.values(PELAGIOS_LAYER_SHA256)).size).toBe(PELAGIOS_DATASETS.length);
	});

	test('a layer that is the pinned file is read under the declared ceiling', async () => {
		const site = cappedSite({ [LAYER]: { status: 200, body: BODY } });
		const bytes = await readPelagiosLayer('provinces', site.deps, { provinces: sha256(BODY) });
		expect(new TextDecoder().decode(bytes)).toBe(BODY);
		expect(site.ceilings.get(LAYER)).toBe(PELAGIOS_LAYER_MAX_BYTES);
	});

	test('a layer that differs from the pinned file is refused', async () => {
		const site = cappedSite({ [LAYER]: { status: 200, body: `${BODY}\n` } });
		const error = await failureOf(
			readPelagiosLayer('provinces', site.deps, { provinces: sha256(BODY) }),
		);
		expect(error.code).toBe('security.outbound_failed');
		expect(error.message).toContain(`expected ${sha256(BODY)}`);
	});

	test('the real pins refuse a body that is not the pinned file', async () => {
		const site = cappedSite({ [LAYER]: { status: 200, body: BODY } });
		const error = await failureOf(readPelagiosLayer('provinces', site.deps));
		expect(error.code).toBe('security.outbound_failed');
		expect(error.message).toContain(`expected ${PELAGIOS_LAYER_SHA256.provinces}`);
	});

	test('a layer past the byte ceiling is refused, not read into memory', async () => {
		const site = cappedSite({
			[LAYER]: { status: 200, body: new Uint8Array(PELAGIOS_LAYER_MAX_BYTES + 1) },
		});
		const error = await failureOf(readPelagiosLayer('provinces', site.deps));
		expect(error.code).toBe('harvest.too_large');
	});

	test('a layer that does not answer 2xx is a plain failure', async () => {
		const site = cappedSite({ [LAYER]: { status: 404 } });
		const error = await failureOf(readPelagiosLayer('provinces', site.deps));
		expect(error.code).toBe('tool.action_failed');
	});

	test.each([
		['https://mirror.example/data/provinces.geojson', 302],
		[LAYER.replace('https:', 'http:'), 301],
	])('a redirect to %s is refused, never followed', async (location, status) => {
		const site = cappedSite({ [LAYER]: { status, location } });
		const error = await failureOf(readPelagiosLayer('provinces', site.deps));
		expect(error.code).toBe('harvest.refused');
		expect(site.sent).not.toContain(location);
	});

	test('a layer outside the pinned list is refused before any request', async () => {
		for (const dataset of ['../provinces', 'hasOwnProperty', 'roads']) {
			const site = cappedSite({});
			const error = await failureOf(readPelagiosLayer(dataset, site.deps));
			expect(error.code).toBe('request.invalid_options');
			expect(site.sent).toEqual([]);
		}
	});
});
