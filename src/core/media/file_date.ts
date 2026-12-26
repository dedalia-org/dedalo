/**
 * MEDIA CAPTURE-DATE READER — PHP tool_import_files::get_media_file_date (:421)
 * + ImageMagick::get_date_time_original (:964) + Ffmpeg::get_date_time_original
 * (:1611) + the pdfinfo CreationDate branch.
 *
 * Extracts the capture/creation date of a media file into the sparse dd_date
 * shape component_date stores ({year, month, day, …} — only present fields,
 * PHP dd_date::jsonSerialize filters nulls):
 *
 *   component_image → `identify -format "%[EXIF:DateTimeOriginal]"`, falling
 *                     back to `%[date:modify]` (file metadata/mtime) when the
 *                     EXIF tag is absent — PHP resolution order preserved.
 *   component_av    → `ffprobe -show_format` format.tags.creation_time parsed
 *                     with dd_date::get_dd_date_from_timestamp's regex. NOTE
 *                     the PHP regex only allows a SPACE between date and time,
 *                     so the usual ISO 'T' separator yields year/month/day
 *                     only — parity-pinned, do not "fix".
 *   component_pdf   → `pdfinfo -rawdates` CreationDate line, PDF date format
 *                     D:YYYYMMDD… — PHP stores year/month/day only.
 *
 * FAIL-SOFT CONTRACT (PHP skip-when-empty): a missing file, a missing binary,
 * a spawn failure or an unparseable date all return null — the import's
 * target_date role write is skipped, never a junk date. This is deliberately
 * STRICTER than PHP in one corner: on unparseable tool output PHP builds an
 * all-null dd_date object that set_components_data then persists as
 * `{start:{time:0}}`; the TS reader returns null instead (documented on the
 * ledger row closure — a junk write, not a behavior anyone relies on).
 *
 * `withDedaloTime` is the PHP component_date::save → add_time twin: the
 * PERSISTED start object always carries the freshly server-computed virtual
 * 'time' seconds (never trusted from input).
 */

import { existsSync } from 'node:fs';
import { dirname } from 'node:path';
import { config } from '../../config/config.ts';
import { identifyAvailable, isExecutableFile, runIdentify } from './engine/binaries.ts';
import { probeFormat } from './engine/ffmpeg.ts';
import { sceneToken } from './engine/scene.ts';
import { runBinary } from './engine/spawn.ts';

export {
	addTimeToDateItem,
	type DdDate,
	ddDateToSeconds,
	withDedaloTime,
} from '../concepts/dd_date_time.ts';

import type { DdDate } from '../concepts/dd_date_time.ts';

/** Build a DdDate from ordered field values, dropping undefined/NaN slots. */
function sparseDate(
	fields: Partial<Record<'year' | 'month' | 'day' | 'hour' | 'minute' | 'second' | 'ms', string>>,
	constrain: boolean,
): DdDate | null {
	// PHP setter constrain ranges (class.dd_date.php): out-of-range values are
	// IGNORED with constrain=true (ffprobe path), SET anyway without (identify
	// and pdfinfo paths — PHP logs a warning and stores the value verbatim).
	const ranges: Record<string, [number, number]> = {
		month: [1, 12],
		day: [1, 31],
		hour: [0, 23],
		minute: [0, 59],
		second: [0, 59],
		ms: [0, 999],
	};
	const date: DdDate = {};
	for (const [name, raw] of Object.entries(fields)) {
		if (raw === undefined) continue;
		const value = Number.parseInt(raw, 10);
		if (!Number.isFinite(value)) continue;
		const range = ranges[name];
		if (constrain && range !== undefined && (value < range[0] || value > range[1])) continue;
		date[name as keyof DdDate] = value;
	}
	// PHP returns an all-null dd_date here (persisted as {start:{time:0}} junk);
	// the TS reader refuses the write instead — see the header contract.
	return date.year === undefined ? null : date;
}

/** A digit slot of {@link scanDateTimeOriginal}; every other slot is a set of separator chars. */
const DIGITS = 'digits';

/** The slots after the year, in pattern order: separators are optional single chars. */
const DATE_TIME_ORIGINAL_SLOTS = [
	'-:/.',
	DIGITS,
	'-:/.',
	DIGITS,
	' ',
	DIGITS,
	':',
	DIGITS,
	':',
	DIGITS,
] as const;

/** End of the ASCII digit run of `text` starting at `from`. */
function digitRunEnd(text: string, from: number): number {
	let index = from;
	while (index < text.length && text.charAt(index) >= '0' && text.charAt(index) <= '9') index += 1;
	return index;
}

/**
 * The six captures of the retired PHP-ported
 * `^(-?[0-9]+)[-:/.]?([0-9]+)?[-:/.]?([0-9]+)? ?([0-9]+)?:?([0-9]+)?:?([0-9]+)?$`
 * (undefined = group skipped), or null — one left-to-right walk (W3 ReDoS
 * lint, G2 class: the optional separators let a digit run split between up to
 * six groups, and the `$` failure retried every split — polynomial).
 *
 * Greedy is exact here: every slot after the year is optional, so a digit run
 * taken whole and a separator taken at its EARLIEST fitting slot always leave
 * a superset of the remaining slots — the regex's first (greedy) path is the
 * only one that can succeed.
 */
export function scanDateTimeOriginal(text: string): Array<string | undefined> | null {
	const yearDigits = text.startsWith('-') ? 1 : 0;
	let at = digitRunEnd(text, yearDigits);
	if (at === yearDigits) return null;
	const groups: Array<string | undefined> = [text.slice(0, at)];
	for (const slot of DATE_TIME_ORIGINAL_SLOTS) at = consumeDateSlot(text, at, slot, groups);
	return at === text.length ? groups : null;
}

/** One slot of {@link scanDateTimeOriginal} at `at`: the new position (a digit slot pushes its capture). */
function consumeDateSlot(
	text: string,
	at: number,
	slot: string,
	groups: Array<string | undefined>,
): number {
	if (slot === DIGITS) {
		const end = digitRunEnd(text, at);
		groups.push(end > at ? text.slice(at, end) : undefined);
		return end;
	}
	return at < text.length && slot.includes(text.charAt(at)) ? at + 1 : at;
}

/**
 * PHP ImageMagick::get_date_time_original EXIF regex (:968) over the
 * `%[EXIF:DateTimeOriginal]` output ('2011:05:12 10:30:00').
 */
export function parseIdentifyDateTimeOriginal(raw: string): DdDate | null {
	const groups = scanDateTimeOriginal(raw.trim());
	if (groups === null) return null;
	const match = [raw, ...groups];
	// Year, month or day 0 is how a camera with an unset clock writes "no date" (RDA-729).
	if (groups.slice(0, 3).some((part) => part !== undefined && Number(part) === 0)) return null;
	return sparseDate(
		{
			year: match[1],
			month: match[2],
			day: match[3],
			hour: match[4],
			minute: match[5],
			second: match[6],
		},
		false,
	);
}

/**
 * PHP ImageMagick::get_date_time_original fallback regex (:973) over the
 * `%[date:modify]` output ('2026-07-10T08:29:05+00:00'). Group 7 is the
 * fractional-seconds run PHP stores via set_ms.
 */
export function parseIdentifyDateModify(raw: string): DdDate | null {
	const match =
		/^(\d{4})[-:/.]?(\d{2})[-:/.]?(\d{2})T?(\d{2}):(\d{2}):(\d{2})\.?(\d+)?\+?(\d{2})?[-:/.]?(\d{2})?/.exec(
			raw.trim(),
		);
	if (match === null) return null;
	return sparseDate(
		{
			year: match[1],
			month: match[2],
			day: match[3],
			hour: match[4],
			minute: match[5],
			second: match[6],
			ms: match[7],
		},
		false,
	);
}

/**
 * PHP dd_date::get_dd_date_from_timestamp (:841) — the ffprobe creation_time
 * parser. Constrained: out-of-range fields are dropped, and the regex only
 * crosses from date into time over a SPACE, so ISO 'T' timestamps keep
 * year/month/day only (PHP parity — pinned in the gate).
 */
export function parseTimestampDdDate(raw: string): DdDate | null {
	const match = /^(-?[0-9]+)-?([0-9]+)?-?([0-9]+)? ?([0-9]+)?:?([0-9]+)?:?([0-9]+)?/.exec(
		raw.trim(),
	);
	if (match === null) return null;
	return sparseDate(
		{
			year: match[1],
			month: match[2],
			day: match[3],
			hour: match[4],
			minute: match[5],
			second: match[6],
		},
		true,
	);
}

/**
 * PHP pdf branch regex (:474) over the LAST `pdfinfo -rawdates` CreationDate
 * line ("CreationDate:    D:20110816234339-04'00'"). Only year/month/day are
 * read (groups 2-4) — time and timezone are ignored for component storage.
 */
export function parsePdfCreationDate(line: string): DdDate | null {
	const match =
		/(D:)?(\d{4})(\d{2})?(\d{2})?(\d{2})?(\d{2})?(\d{2})?(-|\+|Z)?(\d{2})?('?)(\d{2})?('?)/.exec(
			line,
		);
	if (match === null) return null;
	return sparseDate({ year: match[2], month: match[3], day: match[4] }, false);
}

/**
 * Coders whose `-ping` read stops BEFORE the metadata: ImageMagick's WebP coder
 * returns the size and never opens the EXIF chunk, so its header read answers ''
 * for a photograph that does carry a date (G2-R3-media-ingest-1); its PNG and PSD
 * coders do the same up to 7.1.1-43 (Debian 13 — the Docker image's). Every other
 * format an install accepts by default gives its EXIF to a header read; gated per
 * format by outcome in test/unit/media_file_date.test.ts.
 */
const PING_DROPS_EXIF: ReadonlySet<string> = new Set(['WEBP', 'PNG', 'PSD']);

/** The `%m\n%[EXIF:DateTimeOriginal]` answer: the coder that read the file, and the date or ''. */
function headerAnswer(stdout: string): { coder: string; exif: string } {
	const [coder, ...rest] = stdout.trim().split('\n');
	return { coder: coder as string, exif: rest.join('').trim() };
}

/** component_image: identify EXIF DateTimeOriginal, falling back to date:modify. */
async function imageDate(filePath: string): Promise<DdDate | null> {
	if (!identifyAvailable()) return null; // no binary → skip-when-empty
	// `runIdentify` (engine/binaries.ts), never a bare spawn: this reads a file the
	// user just uploaded, and ImageMagick picks its coder from the CONTENT, so the
	// hardened policy.xml has to be loaded here exactly as it is for a conversion.
	// SEC7-033: `-ping` and representative scene avoid full multi-scene pixel decodes twice per image import.
	const target = sceneToken(filePath, 'representative');
	const scratch = dirname(filePath);
	const header = headerAnswer(
		(
			await runIdentify(
				['-ping', '-quiet', '-format', '%m\n%[EXIF:DateTimeOriginal]', target],
				scratch,
			)
		).stdout,
	);
	let exif = header.exif;
	if (exif === '' && PING_DROPS_EXIF.has(header.coder)) {
		// ONE decode of ONE scene, and only for a coder that needs it — never for every undated image.
		exif = (
			await runIdentify(['-quiet', '-format', '%[EXIF:DateTimeOriginal]', target], scratch)
		).stdout.trim();
	}
	const captured = exif === '' ? null : parseIdentifyDateTimeOriginal(exif);
	if (captured !== null) return captured;
	const modify = (
		await runIdentify(['-ping', '-quiet', '-format', '%[date:modify]', target], scratch)
	).stdout.trim();
	return modify === '' ? null : parseIdentifyDateModify(modify);
}

/** component_av: ffprobe container creation_time (PHP Ffmpeg::get_date_time_original). */
async function avDate(filePath: string): Promise<DdDate | null> {
	if (!isExecutableFile(config.media.binaries.ffprobe)) return null;
	const attributes = (await probeFormat(filePath)) as {
		format?: { tags?: { creation_time?: unknown } };
	} | null;
	const creationTime = attributes?.format?.tags?.creation_time;
	if (typeof creationTime !== 'string' || creationTime === '') return null;
	return parseTimestampDdDate(creationTime);
}

/** component_pdf: pdfinfo -rawdates CreationDate (PHP get_media_file_date pdf case). */
async function pdfDate(filePath: string): Promise<DdDate | null> {
	const pdfinfo = config.media.binaries.pdfinfo;
	if (!isExecutableFile(pdfinfo)) return null;
	const result = await runBinary([pdfinfo, '-rawdates', filePath], { nice: false });
	// PHP merges stderr into stdout (2>&1) and aborts on a failed exec whose
	// output carries 'ERROR:' (stripos); otherwise it parses whatever came back.
	if (result.exitCode !== 0 && /error:/i.test(`${result.stdout}\n${result.stderr}`)) {
		return null;
	}
	// PHP pipes through `grep -i CreationDate` and exec() returns the LAST line.
	const lines = result.stdout.split('\n').filter((line) => /creationdate/i.test(line));
	const lastLine = lines[lines.length - 1];
	if (lastLine === undefined) return null;
	return parsePdfCreationDate(lastLine);
}

/**
 * PHP tool_import_files::get_media_file_date (:421): the capture date of a
 * media file, dispatched by the media component MODEL. Returns null (skip the
 * target_date write) for unknown models, missing files/binaries, tool
 * failures and unparseable dates — the PHP skip-when-empty path.
 */
export async function getMediaFileDate(filePath: string, model: string): Promise<DdDate | null> {
	// A consumed/moved staged file reads as empty tool output in PHP → null.
	if (filePath === '' || !existsSync(filePath)) return null;
	try {
		switch (model) {
			case 'component_image':
				return await imageDate(filePath);
			case 'component_av':
				return await avDate(filePath);
			case 'component_pdf':
				return await pdfDate(filePath);
			default:
				// PHP logs 'Model is not defined' and returns null.
				return null;
		}
	} catch {
		// Spawn/binary failure — PHP's empty shell_exec output path.
		return null;
	}
}
