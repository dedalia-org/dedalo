/**
 * IS IT THE IMAGE IT SAYS IT IS — the check the tile proxy makes on the bytes before it
 * relays them or keeps them.
 *
 * The harvesting door has already refused any 2xx whose `Content-Type` is not one of the
 * four image types, before reading the body. That header is the PROVIDER's claim. The
 * bytes are what a browser (and the cache) will actually hold, and a server that labels
 * an HTML error page `image/png` — or an SVG, which is a document with script — would
 * otherwise be relayed under our own origin. So the route also checks the first bytes
 * against the type's signature:
 *
 *   image/png   89 50 4E 47 0D 0A 1A 0A
 *   image/jpeg  FF D8 FF
 *   image/gif   "GIF87a" or "GIF89a"
 *   image/webp  "RIFF" + 4 size bytes + "WEBP"
 *
 * A signature is not a full decode — it cannot prove the file is well-formed — but it
 * separates every image from every markup document, which is the confusion that matters,
 * and the response is served `nosniff` under `default-src 'none'; sandbox` besides.
 *
 * THE SIZE THE IMAGE DECLARES is the second check, and the one the byte ceiling cannot make.
 * Two megabytes of PNG, JPEG or WebP can legitimately decode to gigapixels, and the page draws
 * a tile as a 256 px square but the browser decodes the file in FULL: a source an editor stored,
 * one whose domain lapsed and was registered again, or a provider that is compromised could hang
 * or crash the tab of everyone who opens the record, and `nosniff` and the sandbox do nothing
 * about that. So the header of each type is read for its width and height (PNG IHDR, GIF logical
 * screen grown by its frame, JPEG start-of-frame, WebP VP8 / VP8L / VP8X) and an image over
 * `RELAYED_IMAGE_LIMITS` — or one whose header does not state a size — is not relayed. A map
 * tile is ONE picture, in every type: an animation multiplies the decode work by its frame
 * count, so an animated GIF (RCX-229), an APNG (acTL) or an animated WebP (VP8X animation flag
 * or an ANMF chunk) states no size (RCY-254). The ceiling is generous for what a
 * map asks for (a tile is 256 px, a retina tile 512, a free WMS image at most 1024 per side) and
 * far under what a decoder chokes on.
 *
 * PURE.
 */

/** The signatures, as byte prefixes (and, for WebP, the four bytes after the size). */
const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const JPEG = [0xff, 0xd8, 0xff];
const GIF_87 = [0x47, 0x49, 0x46, 0x38, 0x37, 0x61];
const GIF_89 = [0x47, 0x49, 0x46, 0x38, 0x39, 0x61];
const RIFF = [0x52, 0x49, 0x46, 0x46];
const WEBP = [0x57, 0x45, 0x42, 0x50];

/** The bytes of `bytes` from `offset` start with `signature`. */
function startsWith(bytes: Uint8Array, signature: readonly number[], offset = 0): boolean {
	return (
		bytes.length >= offset + signature.length &&
		signature.every((byte, index) => bytes[offset + index] === byte)
	);
}

/** One check per media type: the bytes begin like a file of it. */
const MATCHERS: ReadonlyMap<string, (bytes: Uint8Array) => boolean> = new Map([
	['image/png', (bytes: Uint8Array) => startsWith(bytes, PNG)],
	['image/jpeg', (bytes: Uint8Array) => startsWith(bytes, JPEG)],
	['image/gif', (bytes: Uint8Array) => startsWith(bytes, GIF_87) || startsWith(bytes, GIF_89)],
	['image/webp', (bytes: Uint8Array) => startsWith(bytes, RIFF) && startsWith(bytes, WEBP, 8)],
]);

/** True when `bytes` begin like a file of the exact media type `contentType` (parameters aside). */
export function bytesMatchMediaType(bytes: Uint8Array, contentType: string): boolean {
	return MATCHERS.get(bareMediaType(contentType))?.(bytes) === true;
}

/** The exact media type of a `Content-Type` value: lower case, parameters dropped. */
export function bareMediaType(contentType: string): string {
	return (contentType.split(';', 1)[0] ?? '').trim().toLowerCase();
}

/** What an image relayed by the proxy may measure: per side, and in all. */
export const RELAYED_IMAGE_LIMITS = Object.freeze({
	/** Pixels on one side. */
	maxSide: 2048,
	/** Pixels in all (4 Mpx: a 2048 x 2048 image). */
	maxPixels: 4 * 1024 * 1024,
});

/** The width and height an image header declares, in pixels. */
export interface ImageSize {
	readonly width: number;
	readonly height: number;
}

/** A big-endian 16-bit number at `at`. */
function u16be(bytes: Uint8Array, at: number): number {
	return ((bytes[at] ?? 0) << 8) | (bytes[at + 1] ?? 0);
}

/** A little-endian 16-bit number at `at`. */
function u16le(bytes: Uint8Array, at: number): number {
	return (bytes[at] ?? 0) | ((bytes[at + 1] ?? 0) << 8);
}

/** A little-endian 24-bit number at `at`. */
function u24le(bytes: Uint8Array, at: number): number {
	return u16le(bytes, at) | ((bytes[at + 2] ?? 0) << 16);
}

/** A little-endian 32-bit unsigned number at `at`. */
function u32le(bytes: Uint8Array, at: number): number {
	return (u24le(bytes, at) | ((bytes[at + 3] ?? 0) << 24)) >>> 0;
}

/** A big-endian 32-bit unsigned number at `at`. */
function u32be(bytes: Uint8Array, at: number): number {
	return (((bytes[at] ?? 0) << 24) | u24be(bytes, at + 1)) >>> 0;
}

/** A big-endian 24-bit number at `at`. */
function u24be(bytes: Uint8Array, at: number): number {
	return ((bytes[at] ?? 0) << 16) | u16be(bytes, at + 1);
}

/** The four ASCII characters at `at`. */
function fourcc(bytes: Uint8Array, at: number): string {
	return String.fromCharCode(
		bytes[at] ?? 0,
		bytes[at + 1] ?? 0,
		bytes[at + 2] ?? 0,
		bytes[at + 3] ?? 0,
	);
}

/**
 * PNG: the IHDR chunk must come first (8-byte signature, 4-byte length, "IHDR"), then width
 * and height. An APNG is no size at all (RCY-254 — the GIF rule below, for every animated
 * type): its IHDR states only the canvas, while an acTL announces thousands of full-canvas
 * frames a browser decodes one by one.
 */
function pngSize(bytes: Uint8Array): ImageSize | null {
	if (bytes.length < 24 || fourcc(bytes, 12) !== 'IHDR') return null;
	if (pngAnimated(bytes)) return null;
	return { width: u32be(bytes, 16), height: u32be(bytes, 20) };
}

/**
 * Whether the chunks before the first IDAT carry an acTL (the APNG animation control, which
 * the format requires BEFORE the image data). Walked by each chunk's own length (12 bytes of
 * length + type + CRC around its data), as a decoder reads them; the walk ends at IDAT/IEND
 * or where the bytes end.
 */
function pngAnimated(bytes: Uint8Array): boolean {
	for (let cursor = 8; cursor + 8 <= bytes.length; cursor += 12 + u32be(bytes, cursor)) {
		const type = fourcc(bytes, cursor + 4);
		if (type === 'acTL') return true;
		if (type === 'IDAT' || type === 'IEND') return false;
	}
	return false;
}

/**
 * GIF (RCX-229): the logical screen descriptor follows the 6-byte signature — but a browser
 * sizes the canvas from the FRAMES too (Chromium enlarges the screen to a larger first frame),
 * and each image descriptor states its own size up to 65535. So the blocks are WALKED
 * (extensions and image data skipped by their sub-block lengths): the size is the screen
 * grown to cover every frame's rectangle. A map tile is one picture: a second frame (an
 * animation — decode work per frame) or a block the walk cannot read is no size at all, so
 * the image is not relayed.
 */
function gifSize(bytes: Uint8Array): ImageSize | null {
	if (bytes.length < 13) return null;
	const screen = { width: u16le(bytes, 6), height: u16le(bytes, 8) };
	const frame = gifSingleFrame(bytes, 13 + colorTableBytes(bytes[10] ?? 0));
	if (frame === null) return null;
	return {
		width: Math.max(screen.width, frame.left + frame.width),
		height: Math.max(screen.height, frame.top + frame.height),
	};
}

/** A GIF frame's rectangle on the canvas. */
interface GifFrame {
	readonly left: number;
	readonly top: number;
	readonly width: number;
	readonly height: number;
}

const GIF_EXTENSION = 0x21;
const GIF_IMAGE = 0x2c;
const GIF_TRAILER = 0x3b;

/** The bytes of the colour table a packed field announces (its top bit), 0 when none. */
function colorTableBytes(packed: number): number {
	return (packed & 0x80) === 0 ? 0 : 3 * 2 ** ((packed & 0x07) + 1);
}

/** Past the sub-blocks starting at `at` (each a length byte + that many bytes, ended by 0); -1 when cut short. */
function skipSubBlocks(bytes: Uint8Array, at: number): number {
	let cursor = at;
	while (cursor < bytes.length) {
		const size = bytes[cursor] ?? 0;
		if (size === 0) return cursor + 1;
		cursor += size + 1;
	}
	return -1;
}

/** The ONE frame of the GIF whose blocks start at `at`; null for none, more than one, or a block it cannot read. */
function gifSingleFrame(bytes: Uint8Array, at: number): GifFrame | null {
	const frames: GifFrame[] = [];
	for (let cursor = at; inGifBlocks(bytes, cursor); ) {
		const block = gifBlock(bytes, cursor);
		if (block === null) return null;
		if (block.frame !== null) frames.push(block.frame);
		if (frames.length > 1) return null;
		cursor = block.next;
	}
	return frames[0] ?? null;
}

/** `cursor` is on a block: inside the bytes, not the trailer (-1 = sub-blocks cut short). */
function inGifBlocks(bytes: Uint8Array, cursor: number): boolean {
	return cursor > 0 && cursor < bytes.length && bytes[cursor] !== GIF_TRAILER;
}

/** One block at `at`: where the next one starts, and the frame when it is an image; null when unreadable. */
function gifBlock(bytes: Uint8Array, at: number): { next: number; frame: GifFrame | null } | null {
	const introducer = bytes[at];
	if (introducer === GIF_EXTENSION) return { next: skipSubBlocks(bytes, at + 2), frame: null };
	if (introducer !== GIF_IMAGE || at + 10 > bytes.length) return null;
	const frame = {
		left: u16le(bytes, at + 1),
		top: u16le(bytes, at + 3),
		width: u16le(bytes, at + 5),
		height: u16le(bytes, at + 7),
	};
	// image descriptor (10) + local colour table + LZW minimum code size (1), then the data sub-blocks
	const data = at + 10 + colorTableBytes(bytes[at + 9] ?? 0) + 1;
	return { next: skipSubBlocks(bytes, data), frame };
}

/** WebP VP8 (lossy): 3-byte frame tag, start code 9d 01 2a, then 14-bit width and height (the top two bits are scale). */
function webpLossySize(bytes: Uint8Array): ImageSize | null {
	if (bytes.length < 30 || bytes[23] !== 0x9d || bytes[24] !== 0x01 || bytes[25] !== 0x2a) {
		return null;
	}
	return { width: u16le(bytes, 26) & 0x3fff, height: u16le(bytes, 28) & 0x3fff };
}

/** WebP VP8L (lossless): signature byte 0x2f, then width-1 and height-1 as two 14-bit fields of one 32-bit word. */
function webpLosslessSize(bytes: Uint8Array): ImageSize | null {
	if (bytes.length < 25 || bytes[20] !== 0x2f) return null;
	const word = u32le(bytes, 21);
	return { width: (word & 0x3fff) + 1, height: ((word >>> 14) & 0x3fff) + 1 };
}

/** The VP8X flags bit that announces an animation (flags byte at offset 20). */
const WEBP_ANIMATION_FLAG = 0x02;

/**
 * WebP VP8X (extended): flags and 3 reserved bytes, then canvas width-1 and height-1 as 24-bit
 * numbers. An ANIMATED WebP is no size at all (RCY-254, the one-frame law): the animation flag,
 * or any ANMF frame chunk after the VP8X header, refuses it.
 */
function webpExtendedSize(bytes: Uint8Array): ImageSize | null {
	if (bytes.length < 30) return null;
	if (((bytes[20] ?? 0) & WEBP_ANIMATION_FLAG) !== 0 || webpHasChunk(bytes, 30, 'ANMF')) {
		return null;
	}
	return { width: u24le(bytes, 24) + 1, height: u24le(bytes, 27) + 1 };
}

/** Whether a RIFF chunk of `type` follows `at` (each chunk: fourcc, 32-bit size, data padded to even). */
function webpHasChunk(bytes: Uint8Array, at: number, type: string): boolean {
	for (let cursor = at; cursor + 8 <= bytes.length; ) {
		if (fourcc(bytes, cursor) === type) return true;
		const size = u32le(bytes, cursor + 4);
		cursor += 8 + size + (size & 1);
	}
	return false;
}

/** The reader of each WebP first chunk; any other chunk is "no size". */
const WEBP_CHUNK_READERS: ReadonlyMap<string, (bytes: Uint8Array) => ImageSize | null> = new Map([
	['VP8 ', webpLossySize],
	['VP8L', webpLosslessSize],
	['VP8X', webpExtendedSize],
]);

/** WebP: the first chunk after "RIFF....WEBP" is VP8 (lossy), VP8L (lossless) or VP8X (extended, the canvas). */
function webpSize(bytes: Uint8Array): ImageSize | null {
	return WEBP_CHUNK_READERS.get(fourcc(bytes, 12))?.(bytes) ?? null;
}

/** A JPEG start-of-frame marker (baseline, extended, progressive, lossless… but not DHT, JPG or DAC). */
function isStartOfFrame(marker: number): boolean {
	return marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
}

/** A marker with no length field: TEM, SOI and RST0-7. */
function isStandaloneMarker(marker: number): boolean {
	return marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8);
}

/**
 * JPEG: walk the segments (each `FF marker length ...`, the length counting itself) to the
 * start-of-frame, which carries the precision, then height and width. A segment's bytes are
 * skipped by its length, so an embedded thumbnail inside an APP segment is never mistaken for
 * the frame. Reaching the scan, the end of the image or the end of the data without a frame is
 * "no size".
 */
function jpegSize(bytes: Uint8Array): ImageSize | null {
	let at = 2; // past SOI
	while (at + 4 <= bytes.length) {
		if (bytes[at] !== 0xff) return null;
		at = skipFillBytes(bytes, at);
		const step = jpegSegmentStep(bytes, bytes[at + 1] ?? 0, at + 2);
		if ('size' in step) return step.size;
		at = step.next;
	}
	return null;
}

/** EOI or SOS: the end of the image, or its scan, reached before any frame. */
function isEndBeforeFrame(marker: number): boolean {
	return marker === 0xd9 || marker === 0xda;
}

/** The position of the last `FF` of a run at `from`: fill bytes may pad before a marker. */
function skipFillBytes(bytes: Uint8Array, from: number): number {
	let at = from;
	while (bytes[at + 1] === 0xff && at + 2 < bytes.length) at++;
	return at;
}

/** What one JPEG segment tells the walk: the answer (`size`, null for "no size"), or where the next one starts. */
type JpegSegmentStep = { readonly size: ImageSize | null } | { readonly next: number };

/** The step for the segment of `marker`, `at` just past the marker (on its length field, if any). */
function jpegSegmentStep(bytes: Uint8Array, marker: number, at: number): JpegSegmentStep {
	if (isStandaloneMarker(marker)) return { next: at };
	if (isEndBeforeFrame(marker)) return { size: null };
	const length = u16be(bytes, at);
	if (length < 2) return { size: null };
	if (isStartOfFrame(marker)) return { size: jpegFrameSize(bytes, at, length) };
	return { next: at + length };
}

/** A start-of-frame segment's size (precision, then height and width), or null when it is cut short. */
function jpegFrameSize(bytes: Uint8Array, at: number, length: number): ImageSize | null {
	if (length < 8 || at + 7 > bytes.length) return null;
	return { width: u16be(bytes, at + 5), height: u16be(bytes, at + 3) };
}

const SIZE_READERS: ReadonlyMap<string, (bytes: Uint8Array) => ImageSize | null> = new Map([
	['image/png', pngSize],
	['image/jpeg', jpegSize],
	['image/gif', gifSize],
	['image/webp', webpSize],
]);

/**
 * The size the header of `bytes` declares, as the exact media type `contentType` reads it; null
 * when the type is none of the four, the header is cut short or malformed, or it declares an
 * empty image. Call it on bytes `bytesMatchMediaType` has accepted.
 */
export function declaredImageSize(bytes: Uint8Array, contentType: string): ImageSize | null {
	const size = SIZE_READERS.get(bareMediaType(contentType))?.(bytes) ?? null;
	return size !== null && size.width > 0 && size.height > 0 ? size : null;
}

/** True when `size` is within `RELAYED_IMAGE_LIMITS` on each side and in all. */
export function withinRelayedLimits(size: ImageSize): boolean {
	return (
		size.width <= RELAYED_IMAGE_LIMITS.maxSide &&
		size.height <= RELAYED_IMAGE_LIMITS.maxSide &&
		size.width * size.height <= RELAYED_IMAGE_LIMITS.maxPixels
	);
}
