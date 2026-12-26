/**
 * MIME SNIFFER — closed-world magic-byte detection, no third-party library.
 *
 * The upload allowlist is a small, closed universe (engineering/MEDIA_SPEC.md §3), so
 * we sniff by well-known file signatures rather than pulling in a MIME library
 * or trusting the client's Content-Type (never trusted — PHP uses finfo on the
 * temp file). Our signature DB is the allowlist, so anything unrecognized fails
 * closed — which is why a format needs every header its real files open with
 * (RDA-1401: BigTIFF, RF64, QuickTime without `ftyp`), and why `raw`, which no
 * signature admits, cannot be uploaded.
 *
 * PHP references: dd_utils_api::upload finfo sniff (:1079), get_known_mime_types
 * (:3035), chunked re-sniff SEC-066 (:1481-1498).
 */

import { DedaloError } from '../../errors/dedalo_error.ts';

/** A sniffed file kind (the coarse family) + the extensions it maps to. */
export interface SniffResult {
	/** Canonical family label. */
	kind: string;
	/** Extensions this signature legitimately corresponds to (lowercase, no dot). */
	extensions: readonly string[];
}

/**
 * Extensions whose content class is plain text. The text-based 3D formats belong
 * here too: an ASCII .obj/.dae is text, and it must not fail the branch that a
 * binary .fbx (unknown signature → the TEXT_3D_EXTENSIONS fallback) passes.
 */
const TEXT_EXTENSIONS: readonly string[] = [
	'txt',
	'csv',
	'glsl',
	'css',
	'json',
	'xml',
	'geojson',
	'kml',
	'obj',
	'dae',
	'fbx',
];

/**
 * THE extensions each recognized kind may carry: the content check as data. A kind with no
 * extension (html, MEDIA-01) is recognized and never accepted.
 */
const KIND_EXTENSIONS = {
	jpeg: ['jpg', 'jpeg'],
	png: ['png'],
	bmp: ['bmp'],
	tiff: ['tif', 'tiff'],
	psd: ['psd'],
	webp: ['webp'],
	wav: ['wav', 'wave'],
	avi: ['avi'],
	heic: ['heic'],
	avif: ['avif'],
	mov: ['mov'],
	mp4: ['mp4', 'mov', 'm4v'],
	aiff: ['aiff', 'aif'],
	mp3: ['mp3'],
	flv: ['flv'],
	mpeg: ['mpg', 'mpeg', 'vob'],
	pdf: ['pdf'],
	rtf: ['rtf'],
	ole: ['doc', 'ppt'],
	zip: ['zip', 'odt', 'ods', 'pages', 'ppt', 'doc'],
	glb: ['glb'],
	svg: ['svg'],
	gltf: ['gltf', 'json'],
	html: [],
	text: TEXT_EXTENSIONS,
} as const satisfies Record<string, readonly string[]>;

/**
 * Text-based 3D formats have no reliable magic: accepted by extension ONLY when the buffer is
 * not a recognized OTHER binary (prevents a .jpg renamed to .obj sneaking through).
 */
const TEXT_3D_EXTENSIONS: ReadonlySet<string> = new Set(['obj', 'fbx', 'dae']);

/** Every extension some file could pass the content check under. */
const ADMISSIBLE_EXTENSIONS: ReadonlySet<string> = new Set([
	...Object.values(KIND_EXTENSIONS).flat(),
	...TEXT_3D_EXTENSIONS,
]);

/**
 * Can a file with this extension be uploaded at all? `raw` cannot: no signature admits it, so
 * it is never OFFERED (section/media_features.ts), though a stored one is still found
 * (`resolveMaster` walks the configured list). Owner ruling 2026-12-24 (RDA-1401).
 */
export function isAdmissibleExtension(extension: string): boolean {
	return ADMISSIBLE_EXTENSIONS.has(extension.toLowerCase().replace(/^\./, ''));
}

function sniffed(kind: keyof typeof KIND_EXTENSIONS): SniffResult {
	return { kind, extensions: KIND_EXTENSIONS[kind] };
}

/** Read bytes at an offset and compare to a signature (numbers or null=wildcard). */
function matchAt(
	bytes: Uint8Array,
	offset: number,
	signature: readonly (number | null)[],
): boolean {
	if (offset + signature.length > bytes.length) return false;
	for (let i = 0; i < signature.length; i++) {
		const expected = signature[i];
		if (expected !== null && bytes[offset + i] !== expected) return false;
	}
	return true;
}

function asciiAt(bytes: Uint8Array, offset: number, text: string): boolean {
	if (offset + text.length > bytes.length) return false;
	for (let i = 0; i < text.length; i++) {
		if (bytes[offset + i] !== text.charCodeAt(i)) return false;
	}
	return true;
}

/** TIFF, either byte order: classic (0x2A) or BigTIFF (0x2B, 64-bit offsets: scans over 4 GB). */
function isTiff(bytes: Uint8Array): boolean {
	return [0x2a, 0x2b].some(
		(magic) =>
			matchAt(bytes, 0, [0x49, 0x49, magic, 0x00]) || matchAt(bytes, 0, [0x4d, 0x4d, 0x00, magic]),
	);
}

/** A WAV over 4 GB: the RIFF id is RF64 (EBU Tech 3306) or BW64 (ITU-R BS.2088). */
export function isLargeWave(bytes: Uint8Array): boolean {
	return (asciiAt(bytes, 0, 'RF64') || asciiAt(bytes, 0, 'BW64')) && asciiAt(bytes, 8, 'WAVE');
}

/** The atoms a QuickTime file written before the `ftyp` box existed may open with. */
const CLASSIC_QUICKTIME_ATOMS = ['moov', 'mdat', 'wide', 'free', 'skip', 'pnot'] as const;

/**
 * A classic QuickTime file: no `ftyp`, its first atom is one of the format's own. The atom
 * names are ordinary words, so a TEXT whose fifth letter starts one of them is not a film:
 * an atom's binary size or payload always holds a byte no text does.
 */
function isClassicQuickTime(bytes: Uint8Array): boolean {
	return CLASSIC_QUICKTIME_ATOMS.some((atom) => asciiAt(bytes, 4, atom)) && !looksLikeText(bytes);
}

/**
 * MP3: an ID3v2 tag, or a bare Layer III frame — the 11 sync bits, then the version (MPEG 1,
 * 2 or 2.5) and either value of the CRC bit.
 */
const MP3_FRAME_SECOND_BYTES: ReadonlySet<number | undefined> = new Set([
	0xfb, 0xfa, 0xf3, 0xf2, 0xe3, 0xe2,
]);

function isMp3(bytes: Uint8Array): boolean {
	return asciiAt(bytes, 0, 'ID3') || (bytes[0] === 0xff && MP3_FRAME_SECOND_BYTES.has(bytes[1]));
}

/**
 * Sniff a buffer to a media kind. Returns null when the signature is unknown —
 * the caller MUST fail closed. Order matters (container checks before generic).
 */
export function sniffBytes(bytes: Uint8Array): SniffResult | null {
	// --- Images ---
	if (matchAt(bytes, 0, [0xff, 0xd8, 0xff])) return sniffed('jpeg');
	if (matchAt(bytes, 0, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return sniffed('png');
	if (matchAt(bytes, 0, [0x42, 0x4d])) return sniffed('bmp');
	if (isTiff(bytes)) return sniffed('tiff');
	if (matchAt(bytes, 0, [0x38, 0x42, 0x50, 0x53])) return sniffed('psd');
	// RIFF containers: WEBP (image) and WAV/AVI (av) share the RIFF header.
	if (asciiAt(bytes, 0, 'RIFF')) {
		if (asciiAt(bytes, 8, 'WEBP')) return sniffed('webp');
		if (asciiAt(bytes, 8, 'WAVE')) return sniffed('wav');
		if (asciiAt(bytes, 8, 'AVI ')) return sniffed('avi');
	}
	if (isLargeWave(bytes)) return sniffed('wav');
	// ISO-BMFF (ftyp box): heic/avif (image) and mp4/mov (av) — dispatch on the brand.
	if (asciiAt(bytes, 4, 'ftyp')) {
		const brand = String.fromCharCode(bytes[8] ?? 0, bytes[9] ?? 0, bytes[10] ?? 0, bytes[11] ?? 0);
		if (brand.startsWith('hei') || brand === 'mif1' || brand === 'msf1') return sniffed('heic');
		if (brand.startsWith('avif') || brand === 'avis') return sniffed('avif');
		if (brand === 'qt  ') return sniffed('mov');
		// isom/mp42/mp41/M4V/dash… → mp4 family
		return sniffed('mp4');
	}
	if (isClassicQuickTime(bytes)) return sniffed('mov');

	// --- Audio/Video ---
	if (asciiAt(bytes, 0, 'FORM') && (asciiAt(bytes, 8, 'AIFF') || asciiAt(bytes, 8, 'AIFC')))
		return sniffed('aiff');
	if (isMp3(bytes)) return sniffed('mp3');
	if (asciiAt(bytes, 0, 'FLV')) return sniffed('flv');
	// MPEG program stream (VOB/MPG/MPEG): pack header 00 00 01 BA, or sequence 00 00 01 B3.
	if (matchAt(bytes, 0, [0x00, 0x00, 0x01, 0xba]) || matchAt(bytes, 0, [0x00, 0x00, 0x01, 0xb3]))
		return sniffed('mpeg');

	// --- Documents ---
	if (asciiAt(bytes, 0, '%PDF-')) return sniffed('pdf');
	if (asciiAt(bytes, 0, '{\\rtf')) return sniffed('rtf');
	// OLE compound file (legacy .doc/.ppt)
	if (matchAt(bytes, 0, [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1])) return sniffed('ole');
	// ZIP (also OOXML docx/pptx, ODF odt/ods, iWork .pages, some 3D .zip)
	if (matchAt(bytes, 0, [0x50, 0x4b, 0x03, 0x04]) || matchAt(bytes, 0, [0x50, 0x4b, 0x05, 0x06]))
		return sniffed('zip');

	// --- 3D ---
	if (asciiAt(bytes, 0, 'glTF')) return sniffed('glb');

	// --- SVG / text-based (XML) ---
	if (looksLikeSvg(bytes)) return sniffed('svg');
	if (looksLikeGltfJson(bytes)) return sniffed('gltf');

	// --- Plain text (csv / txt / json / xml …) ---
	// These have NO magic bytes in PHP either: finfo classifies them by content
	// class (text/plain → txt|glsl|csv, text/csv, application/json,
	// application/xml, text/css — get_known_mime_types :3035) and the upload
	// cross-checks the declared extension against that entry. The import tools
	// (tool_import_dedalo_csv, …) ride the same upload endpoint, so without this
	// branch every CSV upload dies in the SEC-066 re-sniff on join.
	if (looksLikeText(bytes)) {
		// MEDIA-01: HTML is not an allowed upload under ANY extension (a stored-XSS
		// vector with no legitimate media use). PHP rejects it the same way — finfo
		// reports text/html, which is absent from the allowlist. An empty extension
		// list means "recognized content, never accepted".
		if (looksLikeHtml(bytes)) return sniffed('html');
		return sniffed('text');
	}

	return null;
}

/**
 * Text = no NUL and no binary control bytes in the sampled prefix. Deliberately
 * charset-agnostic (a latin-1 CSV out of Excel is text just like a UTF-8 one),
 * matching finfo's ASCII/ISO-8859/UTF-8 text classes. Empty input is NOT text —
 * finfo calls it application/x-empty, which the allowlist rejects.
 */
function looksLikeText(bytes: Uint8Array): boolean {
	if (bytes.length === 0) return false;
	const sample = bytes.subarray(0, 8192);
	for (const byte of sample) {
		// The whitespace controls a text file legitimately carries.
		if (byte === 0x09 || byte === 0x0a || byte === 0x0b || byte === 0x0c || byte === 0x0d) continue;
		if (byte < 0x20 || byte === 0x7f) return false;
	}
	return true;
}

/** An HTML document (MEDIA-01: rejected whatever extension it is declared under). */
function looksLikeHtml(bytes: Uint8Array): boolean {
	const head = new TextDecoder('utf-8', { fatal: false })
		.decode(bytes.slice(0, 512))
		.replace(/^﻿/, '')
		.trimStart()
		.toLowerCase();
	return (
		head.startsWith('<!doctype html') ||
		head.startsWith('<html') ||
		head.startsWith('<head') ||
		head.startsWith('<body') ||
		head.startsWith('<script')
	);
}

/** SVG = XML text whose first significant tag is <svg (allowing BOM / <?xml / comments). */
function looksLikeSvg(bytes: Uint8Array): boolean {
	const head = new TextDecoder('utf-8', { fatal: false }).decode(bytes.slice(0, 512)).toLowerCase();
	if (!head.includes('<svg')) return false;
	// Must look like XML/SVG start, not an HTML doc that merely mentions svg.
	const trimmed = head.replace(/^﻿/, '').trimStart();
	return trimmed.startsWith('<?xml') || trimmed.startsWith('<svg') || trimmed.startsWith('<!--');
}

/** glTF JSON = a JSON object carrying an "asset" with a "version". */
function looksLikeGltfJson(bytes: Uint8Array): boolean {
	const head = new TextDecoder('utf-8', { fatal: false }).decode(bytes.slice(0, 512));
	const trimmed = head.replace(/^﻿/, '').trimStart();
	return trimmed.startsWith('{') && /"asset"\s*:/.test(head);
}

/**
 * Sniff a file and confirm the signature is consistent with the declared
 * extension. Returns the normalized extension on success, throws on mismatch or
 * unknown signature (fail-closed). An extension no signature admits is refused by
 * its name, before the bytes are judged.
 */
export function sniffAndValidate(bytes: Uint8Array, declaredExtension: string): string {
	const ext = declaredExtension.toLowerCase().replace(/^\./, '');
	if (ext !== '' && !ADMISSIBLE_EXTENSIONS.has(ext)) {
		// PUBLIC: the declared extension and this module's own list.
		const reason = `Dédalo does not accept '.${ext}' files. It accepts: ${[...ADMISSIBLE_EXTENSIONS].join(', ')}`;
		throw new DedaloError('media.upload_rejected', { message: reason, publicMessage: reason });
	}
	const result = sniffBytes(bytes);
	if (result === null) {
		// Unknown signature. Allow only the extension-only text 3D formats, and
		// only when the bytes are not a recognized binary of another family.
		if (TEXT_3D_EXTENSIONS.has(ext)) return ext;
		// PUBLIC: `ext` is the lowercased declared extension and `kind` is this
		// module's own family label — the curator needs both to fix the upload.
		const reason = `Unrecognized file signature (declared '.${ext}') — rejected`;
		throw new DedaloError('media.upload_rejected', { message: reason, publicMessage: reason });
	}
	if (result.extensions.length === 0) {
		// A content class that is recognized but never accepted (html — MEDIA-01).
		const reason = `File content is ${result.kind}, which is not an allowed upload type — rejected`;
		throw new DedaloError('media.upload_rejected', { message: reason, publicMessage: reason });
	}
	if (!result.extensions.includes(ext)) {
		// The bytes ARE a known type but not the declared extension.
		const reason = `File signature (${result.kind}) does not match declared extension '.${ext}' — rejected`;
		throw new DedaloError('media.upload_rejected', { message: reason, publicMessage: reason });
	}
	return ext;
}

/** Test-only surface (engineering/CONVENTIONS.md §3). */
export const __test = { KIND_EXTENSIONS, TEXT_3D_EXTENSIONS };
