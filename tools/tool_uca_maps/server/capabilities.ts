/**
 * `get_capabilities`: which binaries this install has, reported for diagnostics
 * and gates; the actions themselves refuse with `tool.dependency_unavailable`
 * (`resolveGdalBinary`/`resolveMagickBinary`). Core has no config key for GDAL,
 * so it is looked up on $PATH; ImageMagick goes through core's
 * install-configured resolver (`media/engine/binaries.ts`).
 */

import { DedaloError, logError, ok, toDedaloError } from '../../../src/core/errors/index.ts';
import { identifyAvailable } from '../../../src/core/media/engine/binaries.ts';
import { runBinary } from '../../../src/core/media/engine/spawn.ts';
import {
	type ToolActionContext,
	type ToolResponse,
	toolRequestId,
} from '../../../src/core/tools/module.ts';
import { deadlineBoundMs } from './action_deadline.ts';
import { externalImagesEnabled } from './external_image.ts';
import { type GazetteerCapability, probeGazetteers } from './gazetteer_store.ts';

/** One external binary's availability, resolved path and self-reported version: what
 * `gdal.ts` resolves through, never sent to the browser as is. */
export interface BinaryCapability {
	available: boolean;
	path: string | null;
	version: string | null;
}

/** First non-empty line of a version banner (`gdalinfo --version` → one line). */
function firstLine(text: string): string | null {
	const line = text.split('\n')[0]?.trim();
	return line !== undefined && line !== '' ? line : null;
}

/** A `--version` run's own bound; inside an action, cut to what it has left. Exported for the budget gate. */
export const PROBE_TIMEOUT_MS = 5000;

/**
 * Resolve `name` on $PATH and confirm it runs `versionArgs`. `gdal.ts` resolves
 * through this too: a broken binary must read as unavailable on both sides, so
 * a conversion fails `tool.dependency_unavailable`, never `tool.action_failed`.
 */
export async function probeOnPath(
	name: string,
	versionArgs: readonly string[],
): Promise<BinaryCapability> {
	const resolved = Bun.which(name);
	if (resolved === null) {
		return { available: false, path: null, version: null };
	}
	const probe = await runBinary([resolved, ...versionArgs], {
		timeoutMs: deadlineBoundMs(PROBE_TIMEOUT_MS, `probe ${name}`, false),
		nice: false,
	});
	return {
		available: probe.ok,
		path: resolved,
		version: probe.ok ? firstLine(probe.stdout) : null,
	};
}

/** `-if`, which every GDAL file read names, exists from GDAL 3.2 on. */
export const GDAL_MIN_VERSION: readonly [major: number, minor: number] = [3, 2];

/**
 * Whether a `--version` banner ("GDAL 3.6.2, released …") is at least
 * GDAL_MIN_VERSION. A banner that names no version is not: below the floor
 * every action would fail as `tool.action_failed` on `-if`.
 */
export function meetsGdalMinVersion(banner: string | null): boolean {
	const match = /^GDAL (\d+)\.(\d+)/.exec(banner ?? '');
	if (match === null) return false;
	const [major, minor] = [Number(match[1]), Number(match[2])];
	const [floorMajor, floorMinor] = GDAL_MIN_VERSION;
	return major > floorMajor || (major === floorMajor && minor >= floorMinor);
}

/**
 * A GDAL probe as `get_capabilities` reports it: below GDAL_MIN_VERSION the
 * binary runs but every action would refuse, so it reads as unavailable, the
 * same verdict `resolveGdalBinary` gives when an action asks for it.
 */
export function gdalCapability(probe: BinaryCapability): BinaryCapability {
	return { ...probe, available: probe.available && meetsGdalMinVersion(probe.version) };
}

/**
 * A binary as `get_capabilities` reports it to any reader of the record: whether it
 * works and its version number. Its path and full banner describe the server, not
 * what the tool can do, so they stay on it.
 */
export interface ReportedBinary {
	available: boolean;
	version: string | null;
}

const isDigit = (char: string): boolean => char >= '0' && char <= '9';

/** One past the run of digits that starts at `from`. */
function digitsEnd(text: string, from: number): number {
	let end = from;
	while (isDigit(text.charAt(end))) end += 1;
	return end;
}

/**
 * The version number a banner names ("GDAL 3.6.2, released 2023/01/02" → "3.6.2"): the
 * first run of digits followed by `.digits` groups. A scan, not `/\d+(?:\.\d+)+/`, which
 * retries from every digit of a long dotless run (quadratic).
 */
export function versionNumber(banner: string | null): string | null {
	const text = banner ?? '';
	let at = 0;
	while (at < text.length) {
		if (!isDigit(text.charAt(at))) {
			at += 1;
			continue;
		}
		const start = at;
		at = digitsEnd(text, at);
		let end = start;
		while (text.charAt(at) === '.' && isDigit(text.charAt(at + 1))) {
			at = digitsEnd(text, at + 1);
			end = at;
		}
		if (end > start) return text.slice(start, end);
	}
	return null;
}

/** A probe as the browser sees it. */
export function reportedBinary(probe: BinaryCapability): ReportedBinary {
	return { available: probe.available, version: versionNumber(probe.version) };
}

/** The capabilities `get_capabilities` reports. */
export interface UcaMapsCapabilities {
	/** `gdalinfo` — raster probing, and the GDAL version every driver shares. */
	gdal: ReportedBinary;
	/** `ogr2ogr` — vector format conversion (SHP/KML downloads, vector uploads). */
	ogr2ogr: ReportedBinary;
	/** `gdal_translate` — raster conversion (GeoTIFF export, image download). */
	gdalTranslate: ReportedBinary;
	/** Core-resolved ImageMagick (the map image as jpg/gif/webp). */
	imagemagick: { available: boolean };
	/** The local gazetteer store: a data directory an install configures, not a
	 * binary (`gazetteer_store.ts`). The client greys out what it cannot serve. */
	gazetteers: GazetteerCapability;
	/** Whether this install allows importing an object's linked images
	 * (`external_image.ts`, on unless turned off): the button shows only then. */
	externalImages: boolean;
}

/** Seams: a gate scripts the binaries and the option without the machine's. */
export interface CapabilitiesDeps {
	readonly probe?: typeof probeOnPath;
	readonly externalImagesOn?: () => Promise<boolean>;
}

/** The option is a DB read: an outage reads as "off", never a 500, but it is
 * logged, or a broken config would silently hide the button. */
async function externalImagesOrOff(read: () => Promise<boolean>): Promise<boolean> {
	try {
		return await read();
	} catch (error) {
		const typed = toDedaloError(error);
		logError(
			new DedaloError('tool.action_failed', {
				message: `get_capabilities could not read external_images_enabled (${typed.code}): ${typed.message}`,
				cause: error,
			}),
			{ subsystem: 'tool_uca_maps' },
		);
		return false;
	}
}

/** Probe every binary `get_capabilities` needs to answer. Never throws. */
export async function probeCapabilities(deps: CapabilitiesDeps = {}): Promise<UcaMapsCapabilities> {
	const probe = deps.probe ?? probeOnPath;
	const [gdal, ogr2ogr, gdalTranslate, gazetteers, externalImages] = await Promise.all([
		probe('gdalinfo', ['--version']).then(gdalCapability).then(reportedBinary),
		probe('ogr2ogr', ['--version']).then(gdalCapability).then(reportedBinary),
		probe('gdal_translate', ['--version']).then(gdalCapability).then(reportedBinary),
		probeGazetteers(),
		externalImagesOrOff(deps.externalImagesOn ?? externalImagesEnabled),
	]);
	return {
		gdal,
		ogr2ogr,
		gdalTranslate,
		// the predicate `resolveMagickBinary` gates on, so the two never disagree
		imagemagick: { available: identifyAvailable() },
		gazetteers,
		externalImages,
	};
}

export async function getCapabilities(context: ToolActionContext): Promise<ToolResponse> {
	return ok(await probeCapabilities(), { requestId: toolRequestId(context) });
}
