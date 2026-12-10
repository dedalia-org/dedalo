/**
 * Fills the dir the `gazetteer_data_path` option names (the tool ships no gazetteer
 * data); ops tooling, never on a request path. Pleiades' index is rebuilt from its own
 * dumps (atlantides.org, CC BY 3.0); the Pelagios layers are fetched from their source
 * at a pinned commit (below). Usage:
 *   bun tools/tool_uca_maps/gazetteers/provision.ts --out <dir>
 */

import { mkdirSync, renameSync, rmSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { DedaloError } from '../../../src/core/errors/index.ts';
import { type HarvestDeps, harvestFetch } from '../../../src/core/harvest/harvest.ts';
import { harvestTooLarge, siteOf } from '../../../src/core/harvest/refusals.ts';

const PLEIADES_HOST = 'atlantides.org';

/** The two dumps weigh ~7 and ~4 MB today: room to grow, never unbounded. */
export const PLEIADES_DUMP_MAX_BYTES = 64 * 1024 * 1024;

/** ~26 and ~17 MB once decompressed (4x the gzip): the download ceiling bounds only
 * the compressed bytes, and a gzip expands without limit unless told one. */
export const PLEIADES_DUMP_MAX_EXPANDED_BYTES = 256 * 1024 * 1024;

const PLEIADES_DUMPS = [
	'https://atlantides.org/downloads/pleiades/dumps/pleiades-places-latest.csv.gz',
	'https://atlantides.org/downloads/pleiades/dumps/pleiades-names-latest.csv.gz',
];

/**
 * The Pelagios layers are Klokan Technologies' Roman Empire vector map data
 * (github.com/klokantech/roman-empire, `data/`), the files v6 shipped. The repo declares
 * no data licence (its BSD-2-Clause is the code's): places, roads, provinces and
 * fortifications come from DARE (Johan Åhlfeldt, CC BY), the `10m_*` layers from
 * Natural Earth (public domain). The commit is the last that changed them.
 */
const PELAGIOS_HOST = 'raw.githubusercontent.com';
const PELAGIOS_COMMIT = '78008b33fc96123c1833df030966fccd9fdbe429';

/** The largest layer weighs ~4.8 MB. */
export const PELAGIOS_LAYER_MAX_BYTES = 16 * 1024 * 1024;

/** Each layer's sha256 at PELAGIOS_COMMIT: a file that differs is refused, never installed. */
export const PELAGIOS_LAYER_SHA256: Readonly<Record<string, string>> = Object.freeze({
	places_high: '4b41782d3d1b6093fc6327d7f1e3dd44eafe455b87b2182017f237036d1d002e',
	places_medium: 'e701e7f209b9ed2d7927c820206db2d08b66ffa1bd98a5ffb924984112781a17',
	places_low: '9d61db1f7fcac438fdd0902e152a7c3ebb7795ca733b2fa0b4f49dc4468d5840',
	places_subsites: 'e3f49eb0bc9eebe970c2ee40904798dcd33e1a68ee13b9eaa9fcd84ebf0bd1f1',
	fortifications: 'f20449fc3a72594d10a88294d0d2c8d3c6b27312a8d6691ab53701674a0bc98d',
	provinces: 'f148ca97f708b2a074112ff4ad6471526b0d683d948d940f27a71fb9114abcc7',
	provinces_label: '16f260976469e840883fb57c04a964704d22633fdd5b078fa8882be613701a71',
	roads_high: '84f324caa58126bc7d0296304f152d283aec8e54125225567b8504ecd86f2f6a',
	roads_low: '3b464fb5c26dbf6797e46d5be753582b950c6350f7a105520af35cf2b3238ee3',
	'10m_lakes': '4d2891cbe7aca4cbcfcc0b652463261e290004bae19c6f0a38abdc21d7ba873a',
	'10m_lakes_label': '7fc0454cc8612dab204eff285bbcf5f65810ddb51ced94a9b075bcf25a22bf27',
	'10m_rivers_lake_centerlines': 'b943fcffae2f97244bd4c291bc3e5b3a926458847899072767f973aaee29d594',
});

/** The layers `gazetteer_store.ts` serves, kept here rather than imported: that
 * module loads the engine's database config, which this script never needs.
 * Exported for the gate that keeps the two lists equal. */
export const PELAGIOS_DATASETS = Object.keys(PELAGIOS_LAYER_SHA256);

/** Where one layer is served at the pinned commit. */
export function pelagiosLayerUrl(dataset: string): string {
	return `https://${PELAGIOS_HOST}/klokantech/roman-empire/${PELAGIOS_COMMIT}/data/${dataset}.geojson`;
}

/**
 * Written beside `target`, then renamed over it: a store re-provisioned while the
 * tool reads it serves the old file or the new one, never half of one.
 */
export async function writeReplacing(target: string, data: string | Uint8Array): Promise<void> {
	const temp = `${target}.${process.pid}.${crypto.randomUUID()}.tmp`;
	try {
		await Bun.write(temp, data);
		renameSync(temp, target);
	} catch (error) {
		rmSync(temp, { force: true });
		throw error;
	}
}

function arg(name: string): string | undefined {
	const index = Bun.argv.indexOf(name);
	return index === -1 ? undefined : Bun.argv[index + 1];
}

/**
 * One CSV row → fields, honouring double-quoted fields with embedded commas
 * (the dumps carry both: author lists and inline JSON geometry).
 */
function splitCsvRow(line: string): string[] {
	const fields: string[] = [];
	let current = '';
	let quoted = false;
	for (let i = 0; i < line.length; i++) {
		const char = line[i];
		if (char === '"') {
			if (quoted && line[i + 1] === '"') {
				current += '"';
				i++;
			} else {
				quoted = !quoted;
			}
		} else if (char === ',' && !quoted) {
			fields.push(current);
			current = '';
		} else {
			current += char;
		}
	}
	fields.push(current);
	return fields;
}

/**
 * Downloads one dump and yields its [title, place id] pairs. A file on
 * another site: the harvesting door, https only, Pleiades' host only, with an
 * explicit byte ceiling. `deps` scripts the site in tests.
 */
export async function readDump(url: string, deps: HarvestDeps = {}): Promise<[string, string][]> {
	console.log(`fetching ${basename(url)}…`);
	const response = await harvestFetch(
		{
			url,
			hosts: [PLEIADES_HOST],
			requireHttps: true,
			maxBytes: PLEIADES_DUMP_MAX_BYTES,
		},
		deps,
	);
	if (!response.ok) {
		throw new DedaloError('tool.action_failed', {
			coordinates: { tool: 'tool_uca_maps' },
			message: `${url} answered ${String(response.status)}`,
		});
	}
	let expanded: Uint8Array;
	try {
		expanded = gunzipSync(response.bytes, { maxOutputLength: PLEIADES_DUMP_MAX_EXPANDED_BYTES });
	} catch (error) {
		if ((error as { code?: unknown }).code === 'ERR_BUFFER_TOO_LARGE') {
			throw harvestTooLarge(siteOf(url), PLEIADES_DUMP_MAX_EXPANDED_BYTES, error);
		}
		throw error;
	}
	const csv = new TextDecoder().decode(expanded);

	const [header, ...rows] = csv.split('\n');
	const columns = splitCsvRow(header ?? '');
	const titleIndex = columns.indexOf('title');
	// the places dump names the place in `path`; the names dump points at it with `pid`
	const pidIndex = columns.indexOf('pid');
	const pathIndex = columns.indexOf('path');
	if (titleIndex === -1 || (pidIndex === -1 && pathIndex === -1)) {
		throw new DedaloError('security.outbound_failed', { message: `${url}: unexpected columns` });
	}

	const pairs: [string, string][] = [];
	for (const row of rows) {
		if (row.trim() === '') continue;
		const fields = splitCsvRow(row);
		const title = (fields[titleIndex] ?? '').trim();
		const reference = (fields[pidIndex] ?? fields[pathIndex] ?? '').trim();
		const id = reference.replace(/^\/places\//, '').split('/')[0] ?? '';
		if (title === '' || !/^[0-9]+$/.test(id)) continue;
		pairs.push([title, id]);
	}
	return pairs;
}

async function buildPleiadesIndex(outDir: string): Promise<void> {
	const seen = new Set<string>();
	const index: [string, string][] = [];
	for (const url of PLEIADES_DUMPS) {
		for (const [title, id] of await readDump(url)) {
			const key = `${title}|${id}`;
			if (seen.has(key)) continue;
			seen.add(key);
			index.push([title, id]);
		}
	}
	const target = join(outDir, 'pleiades.json');
	await writeReplacing(target, JSON.stringify(index));
	console.log(`wrote ${target} (${index.length} names)`);
}

/**
 * One Pelagios layer, refused unless it is byte for byte the pinned file. Same door
 * as the dumps: https only, the one host, an explicit byte ceiling. `deps` scripts
 * the site in tests, and `hashes` lets one pin a body it can build.
 */
export async function readPelagiosLayer(
	dataset: string,
	deps: HarvestDeps = {},
	hashes: Readonly<Record<string, string>> = PELAGIOS_LAYER_SHA256,
): Promise<Uint8Array> {
	const expected = Object.hasOwn(hashes, dataset) ? hashes[dataset] : undefined;
	if (expected === undefined) {
		throw new DedaloError('request.invalid_options', {
			message: `unknown Pelagios layer ${dataset}`,
		});
	}
	const url = pelagiosLayerUrl(dataset);
	console.log(`fetching ${dataset}.geojson…`);
	const response = await harvestFetch(
		{
			url,
			hosts: [PELAGIOS_HOST],
			requireHttps: true,
			maxBytes: PELAGIOS_LAYER_MAX_BYTES,
		},
		deps,
	);
	if (!response.ok) {
		throw new DedaloError('tool.action_failed', {
			coordinates: { tool: 'tool_uca_maps' },
			message: `${url} answered ${String(response.status)}`,
		});
	}
	const actual = new Bun.CryptoHasher('sha256').update(response.bytes).digest('hex');
	if (actual !== expected) {
		throw new DedaloError('security.outbound_failed', {
			message: `${url}: sha256 ${actual}, expected ${expected}`,
		});
	}
	return response.bytes;
}

async function installPelagiosLayers(outDir: string): Promise<void> {
	const target = join(outDir, 'pelagios');
	mkdirSync(target, { recursive: true });
	for (const dataset of PELAGIOS_DATASETS) {
		await writeReplacing(join(target, `${dataset}.geojson`), await readPelagiosLayer(dataset));
	}
	console.log(`wrote ${PELAGIOS_DATASETS.length} Pelagios layers into ${target}`);
}

// a script, and a module its test imports: run only when invoked
if (import.meta.main) {
	const out = arg('--out');
	if (!out) {
		console.error('usage: --out <dir>');
		process.exit(1);
	}
	const outDir = resolve(out);
	mkdirSync(outDir, { recursive: true });

	await buildPleiadesIndex(outDir);
	await installPelagiosLayers(outDir);

	console.log(`Set the tool option "gazetteer_data_path" to: ${outDir}`);
}
