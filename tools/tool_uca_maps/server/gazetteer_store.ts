/**
 * The one door every local gazetteer read goes through. v6 ships ~20 MB of
 * third-party data inside the tool; this tool ships none: the install points the
 * `gazetteer_data_path` tool option at a directory it owns, and capabilities say
 * whether it is there. The dataset NAME comes from the browser, so it is checked
 * against a closed list and the resolved file prefix-checked against the store.
 */

import { realpathSync, statSync } from 'node:fs';
import { basename, isAbsolute, resolve, sep } from 'node:path';
import { DedaloError } from '../../../src/core/errors/index.ts';
import { createDataCache } from '../../../src/core/ontology/cache_factory.ts';
import {
	currentSectionDataGeneration,
	memoizeDataReadAt,
} from '../../../src/core/section_record/save_event.ts';
import { getToolConfigValue } from '../../../src/core/tools/config.ts';
import {
	TOOLS_CONFIG_SECTION_TIPO,
	TOOLS_REGISTER_SECTION_TIPO,
} from '../../../src/core/tools/ontology_map.ts';
import { readUtf8File } from './utf8_file.ts';

/** The tool-config option naming the directory that holds the data files. */
export const GAZETTEER_CONFIG_KEY = 'gazetteer_data_path';

/** v6: `services/pleiades/pleiades.json` — a flat array of [name, id] pairs. */
export const PLEIADES_INDEX_FILE = 'pleiades.json';

/**
 * The twelve layers v6 offers as checkboxes (`special_tools_roman_empire.js`
 * load_pelagios), each a `<name>.geojson` in the store's `pelagios/` subdir.
 * A CLOSED list: the client picks names from it, never a free path.
 */
export const PELAGIOS_DATASETS: readonly string[] = Object.freeze([
	'places_high',
	'places_medium',
	'places_low',
	'places_subsites',
	'fortifications',
	'provinces',
	'provinces_label',
	'roads_high',
	'roads_low',
	'10m_lakes',
	'10m_lakes_label',
	'10m_rivers_lake_centerlines',
]);

/** Where each family lives under the configured directory. */
const PELAGIOS_SUBDIR = 'pelagios';

/**
 * The store is unset or lacks the file this action needs: an install gap, never
 * the caller's input, so the same class a missing GDAL binary raises.
 */
export function gazetteerUnavailable(message: string): DedaloError {
	return new DedaloError('tool.dependency_unavailable', { message });
}

/** A file found, then gone before it is used: a re-provision is replacing it. */
function isGone(error: unknown): boolean {
	return (error as { code?: unknown } | null)?.code === 'ENOENT';
}

/** A store file's text. A file that is not UTF-8 was damaged where it was
 * installed: unavailable, never searched with its names turned into U+FFFD. One
 * gone since it was found is unavailable too, never a raw ENOENT. */
export async function readGazetteerFile(path: string): Promise<string> {
	let text: string | null;
	try {
		text = await readUtf8File(path);
	} catch (error) {
		if (isGone(error)) {
			throw gazetteerUnavailable(`The gazetteer file ${basename(path)} is gone.`);
		}
		throw error;
	}
	if (text === null) {
		throw gazetteerUnavailable(`The gazetteer file ${basename(path)} is not UTF-8.`);
	}
	return text;
}

/** One store file's parse, and the version of the file it was parsed from. */
interface ParsedFile {
	path: string;
	mtimeMs: number;
	size: number;
	parsed: Promise<unknown>;
}

/**
 * Parsed store files by their name in the store: at most one entry per listed file,
 * whatever path it resolves to. The data depends on neither user nor language; a
 * tool-config write empties it (the store may have moved).
 */
const parsedFiles = createDataCache<string, ParsedFile>((cache, sectionTipo) => {
	if (sectionTipo === TOOLS_CONFIG_SECTION_TIPO || sectionTipo === TOOLS_REGISTER_SECTION_TIPO) {
		cache.clear();
	}
});

/**
 * Store file `name` (`PLEIADES_INDEX_FILE` or a `pelagiosDatasetFile`) through
 * `parse`, or null when the store lacks it. Parsed once per version on disk (its
 * path, mtime and size); a failed parse is not kept.
 */
export async function readGazetteerParsed<T>(
	dir: string,
	name: string,
	parse: (text: string) => T,
): Promise<T | null> {
	const generation = currentSectionDataGeneration(); // before the first await
	const path = gazetteerFilePath(dir, name);
	if (path === null) {
		return null;
	}
	let stat: { mtimeMs: number; size: number };
	try {
		stat = await Bun.file(path).stat();
	} catch (error) {
		if (isGone(error)) {
			return null; // removed since it was found: absent, as if never there
		}
		throw error;
	}
	const { mtimeMs, size } = stat;
	const hit = parsedFiles.get(name);
	if (hit !== undefined && hit.path === path && hit.mtimeMs === mtimeMs && hit.size === size) {
		return hit.parsed as Promise<T>;
	}
	const parsed = readGazetteerFile(path).then(parse);
	// a tool-config write during the stat must not be undone by this entry
	memoizeDataReadAt(parsedFiles, name, { path, mtimeMs, size, parsed }, generation);
	parsed.catch(() => {
		if (parsedFiles.get(name)?.parsed === parsed) {
			parsedFiles.delete(name);
		}
	});
	return parsed;
}

/**
 * The configured store directory, or null when unset/unusable. Resolved
 * through `realpathSync` so the prefix check below compares canonical paths.
 */
export async function resolveGazetteerDir(): Promise<string | null> {
	const raw = String((await getToolConfigValue('tool_uca_maps', GAZETTEER_CONFIG_KEY, '')) ?? '');
	const trimmed = raw.trim();
	// relative would resolve against the server's cwd — an install setting
	// names a place on disk, not a path relative to however it was started
	if (trimmed === '' || !isAbsolute(trimmed)) {
		return null;
	}
	try {
		const real = realpathSync(trimmed);
		return statSync(real).isDirectory() ? real : null;
	} catch {
		return null;
	}
}

/**
 * Canonical path of one store file, or null when it escapes the store or is
 * absent. `relative` is built by this module's own callers from the closed
 * lists above — never concatenated from a raw client string.
 */
export function gazetteerFilePath(dir: string, relative: string): string | null {
	const target = resolve(dir, relative);
	if (target !== dir && !target.startsWith(dir + sep)) {
		return null;
	}
	// unresolvable is absent, as existsSync read it: gone since a check, a file where
	// a folder should be, a symlink loop, a folder the server may not enter
	let real: string;
	try {
		// a symlink inside the store may still point outside it
		real = realpathSync(target);
	} catch {
		return null;
	}
	return real === dir || real.startsWith(dir + sep) ? real : null;
}

/** Path of the Pleiades name→id index inside `dir`, or null if absent. */
export function pleiadesIndexPath(dir: string): string | null {
	return gazetteerFilePath(dir, PLEIADES_INDEX_FILE);
}

/** One Pelagios dataset's name in the store, or null when it is not on the list. */
export function pelagiosDatasetFile(dataset: string): string | null {
	return PELAGIOS_DATASETS.includes(dataset) ? `${PELAGIOS_SUBDIR}/${dataset}.geojson` : null;
}

/** Path of one Pelagios dataset inside `dir`, or null if absent/unknown. */
export function pelagiosDatasetPath(dir: string, dataset: string): string | null {
	const file = pelagiosDatasetFile(dataset);
	return file === null ? null : gazetteerFilePath(dir, file);
}

/** What `get_capabilities` reports about the local gazetteer store. */
export interface GazetteerCapability {
	/** An absolute, existing directory is configured. */
	configured: boolean;
	/** The Pleiades name→id index is present in it. */
	pleiades: boolean;
	/** Which of PELAGIOS_DATASETS are actually present (may be empty). */
	pelagios: string[];
}

/**
 * Probe the store. Reports WHAT is available, never WHERE — the capabilities
 * panel is a client payload, and the install's directory layout is not part
 * of the question "can I search Pleiades here". Never throws.
 */
export async function probeGazetteers(): Promise<GazetteerCapability> {
	// the config read is a DB query: a probe that answers "what do you have"
	// must degrade to "nothing", never propagate an outage as a 500 (and it is
	// what keeps `get_capabilities` answerable on the DB-less test tier)
	let dir: string | null = null;
	try {
		dir = await resolveGazetteerDir();
	} catch {
		return { configured: false, pleiades: false, pelagios: [] };
	}
	if (dir === null) {
		return { configured: false, pleiades: false, pelagios: [] };
	}
	return {
		configured: true,
		pleiades: pleiadesIndexPath(dir) !== null,
		pelagios: PELAGIOS_DATASETS.filter((name) => pelagiosDatasetPath(dir, name) !== null),
	};
}
