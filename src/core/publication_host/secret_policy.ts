/**
 * WHAT NEVER LEAVES FOR A PUBLICATION HOST — the ONE secret-refusal policy every byte the engine
 * ships to a publication host passes (RCY-256): the kit (kit.ts kitProblems — both builders) and
 * the Publication API bundles (api_bundles.ts — the verified AND the unreleased road, the API
 * tree's files and v2's installed node_modules alike).
 *
 * Two questions, both on the file itself, never on where it came from:
 *   - its NAME (`isShippedSecretName`, the last path segment): a credential, a key, an env file
 *     other than the shipped `.env.example`, or a copy of the v1 operator config
 *     (`server_config_api*` — `server_config_api.php.orig`, `…php~`, `server_config_api.bak.php`:
 *     every one carries the work system's MariaDB credentials; the tracked
 *     `sample.server_config_api.php` does not start with that name);
 *   - its BYTES (`holdsPrivateKeyBytes`): a PEM private key with a body, whatever the name —
 *     encrypted ones (RFC 1421 `Proc-Type`/`DEK-Info` headers), PGP secret key blocks, and one
 *     stored JSON-escaped (a service-account file's `"private_key": "-----BEGIN …\nMIIE…"`).
 *
 * WHY A POLICY AND NOT A LIST OF PATHS. The API tree's census leaves out the EXACT basenames
 * `.env` and `server_config_api.php` (publication_manifest.ts, bound to the ignore files) — a
 * tolerance rule, not a secret rule. A verified release never meets anything else: its tree is a
 * git archive. An unreleased build ships the tree AS IT STANDS (WC-2026-11-29), so an operator's
 * `v2/.env.bak` or a key dropped beside the code would have been hashed, packed and installed on
 * the publication (DMZ) machine. A refusal names every offending file; nothing is built.
 *
 * Pure (no I/O). `isSecretPath` keeps its retired regex's semantics widened only where named
 * (key extensions in any case, more containers): redos_timing_proofs_ops_native holds it equal to
 * that widened reference. `holdsPrivateKeyBlock` equals its retired regex on armour without
 * headers, escapes or `BLOCK` (the same proof); the widened paths are held by their outcome gate
 * (publication_host_shipped_secret_native) and a linear-time proof. A PUBLIC certificate or key
 * still ships (`*.crt`, `*.cer`, a DER certificate or public key, a `CERTIFICATE` / `PUBLIC KEY`
 * block): the policy is about secrets, and a key under a certificate's name is refused by its
 * bytes.
 */

import { isRegexWhitespace } from '../../config/linear_text.ts';
import { skipWhile } from '../install/text_scan.ts';

/**
 * A file never carried, by its LAST path segment: credentials, keys, env files
 * other than the shipped example (`.env.example` — isSecretPath's check). The
 * retired whole-path regex (`(^|\/)(\.env(\.(?!example$)[^/]*)?|…)$`) could
 * only ever match the last segment (no alternative reads a `/`); its lookahead
 * could not be proven by the W3 ReDoS lint's checker.
 *
 * Two parts. The NAMES are exact, as they always were. A key/keystore EXTENSION
 * matches in any letter case (C8, the class RCY-198 closed for the code-tree lanes
 * in update/secret_shape.ts): Windows certificate exports write `BACKUP.PFX`, and
 * `SITE.KEY` is as much a key as `site.key`. Not secret_shape's set: this policy
 * adds `jks` and does not refuse a bare certificate (`crt`/`cer` — public; a key
 * hidden in one is refused by its bytes, holdsPrivateKeyBytes).
 *
 * Review round 2 #7 widened the extensions with the other key/keystore containers (`keystore`,
 * `jceks`, `ppk` — PuTTY, `kdbx` — a password database). A `.der` file is judged by its BYTES
 * (derSecretProblem): it is as often a public certificate as a binary key.
 *
 * A COPY of any of them is the same secret (RDA-447 / RDA-471). A NAME may be followed by anything
 * that starts with a non-alphanumeric character (`credentials~`, `SERVICE_TOKEN.bak`). An EXTENSION
 * may be followed by a separator (`store.jks~`, `site.pfx-old`) or by a copy extension
 * (`site.pfx.old`, `.site.p12.swp`, `site.key.2`); a document or source file about one
 * (`README.KEY.md`, `parser.key.js`) ships. A keystore is binary, so for it the name is the only
 * thing the policy can read; the text of a PEM key is judged by its bytes under any name.
 */
// SEC7-188: case-insensitive matching; strip editor swap/lock/AppleDouble prefixes before stem checks.
const SECRET_NAME_SEGMENT =
	/^(?:\.env(?:\.[^/]*)?|id_(?:rsa|dsa|ecdsa|ed25519)[^/]*|service_token(?:[^a-z0-9/][^/]*)?|credentials(?:[^a-z0-9/][^/]*)?)$/i;
/** Tested on ONE path segment (no `/`): whatever follows the separator needs no reading. */
const SECRET_KEY_FILE_SEGMENT =
	/\.(?:pem|key|p12|pfx|jks|keystore|jceks|ppk|kdbx)(?:$|[^a-z0-9./]|\.(?:old|bak|backup|orig|sav|save|sw[a-z]|te?mp|copy|prev|disabled|rej|\d))/i;

function stripEditorPrefix(segment: string): string {
	if (segment.startsWith('.#') || segment.startsWith('._')) return segment.slice(2);
	if (segment.startsWith('#') && segment.endsWith('#') && segment.length > 2) {
		return segment.slice(1, -1);
	}
	return segment;
}

function stripLeadingDotPrefix(segment: string): string {
	if (segment[0] === '.' && segment[1] === '.') return segment.slice(1);
	if (
		segment.startsWith('.') &&
		/^\.(?:server_config_api|service_token|credentials|id_(?:rsa|dsa|ecdsa|ed25519))/.test(segment)
	) {
		return segment.slice(1);
	}
	return segment;
}

function normalizedSecretSegment(path: string): string {
	const segment = path.slice(path.lastIndexOf('/') + 1).toLowerCase();
	// Strip leading editor backup/swap/lock/AppleDouble prefixes (e.g. .#, #foo#, ._, ..env.swp, .server_config_api.php.swp).
	return stripLeadingDotPrefix(stripEditorPrefix(segment));
}

export function isSecretPath(path: string): boolean {
	const raw = path.slice(path.lastIndexOf('/') + 1);
	const segment = normalizedSecretSegment(path);
	const named = SECRET_NAME_SEGMENT.test(segment) || SECRET_KEY_FILE_SEGMENT.test(segment);
	return named && raw !== '.env.example';
}

/**
 * A PEM private key WITH a body (a code constant naming the armour line has
 * none): `-----BEGIN <label>PRIVATE KEY-----`, ≥ 64 base64/whitespace
 * characters, `-----END <label>PRIVATE KEY-----` — the retired regex
 * `/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----\s*[A-Za-z0-9+/=\s]{64,}-----END [A-Z0-9 ]*PRIVATE KEY-----/`
 * as one walk (its `{64,}` could not be proven in the W3 ReDoS lint's budget).
 * The label and body classes hold no `-`, so each run is read whole and the
 * next armour must start where it stops; a failed BEGIN leaves no later BEGIN
 * inside the label and body runs it read.
 *
 * Widened (review round 2 #7), each only where the retired regex could not match:
 *   - the label may end `PRIVATE KEY BLOCK` (RFC 4880: a PGP secret key);
 *   - up to PEM_HEADER_LINES_MAX armour headers `Name: value` may stand before the body
 *     (RFC 1421 `Proc-Type: 4,ENCRYPTED` / `DEK-Info:`, RFC 4880 `Version:`/`Comment:`), each
 *     line at most PEM_HEADER_LINE_MAX characters. A header VALUE may hold another BEGIN, whose
 *     walk then re-reads the run after it: at most the BEGINs that fit in the header window
 *     (PEM_HEADER_LINES_MAX × PEM_HEADER_LINE_MAX characters) share one run — a bounded constant
 *     factor, so the walk stays linear (a planted worst case is some 60× a plain scan);
 *   - the body may hold a backslash, and a line break may be the two characters `\n`/`\r`
 *     (a key stored JSON-escaped: a cloud service-account file's `private_key`).
 */
const PEM_BEGIN = '-----BEGIN ';
const PEM_END = '-----END ';
const PEM_DASHES = '-----';
const PEM_KEY_LABEL_END = 'PRIVATE KEY';
const PEM_BODY_MIN = 64;

function isPemLabelChar(char: string): boolean {
	return /^[A-Z0-9 ]$/.test(char);
}

function isPemBodyChar(char: string): boolean {
	return /^[A-Za-z0-9+/=\\]$/.test(char) || isRegexWhitespace(char);
}

const PGP_KEY_LABEL_END = 'PRIVATE KEY BLOCK';

/** `<label>PRIVATE KEY-----` / `<label>PRIVATE KEY BLOCK-----` at `at` — the index past it, or -1. */
function privateKeyArmourEnd(text: string, at: number): number {
	const labelEnd = skipWhile(text, at, isPemLabelChar);
	const label = text.slice(at, labelEnd);
	const named = label.endsWith(PEM_KEY_LABEL_END) || label.endsWith(PGP_KEY_LABEL_END);
	return named && text.startsWith(PEM_DASHES, labelEnd) ? labelEnd + PEM_DASHES.length : -1;
}

const PEM_HEADER_LINES_MAX = 8;
const PEM_HEADER_LINE_MAX = 256;
const PEM_HEADER_NAME_MAX = 32;
/** A line break written JSON-escaped: the two characters `\n` (or `\r`). */
const ESCAPED_BREAKS = ['\\n', '\\r'];

/** Past blank space and JSON-escaped line breaks. */
function skipBreaks(text: string, at: number): number {
	let pos = skipWhile(text, at, isRegexWhitespace);
	while (ESCAPED_BREAKS.some((escaped) => text.startsWith(escaped, pos))) {
		pos = skipWhile(text, pos + 2, isRegexWhitespace);
	}
	return pos;
}

/** The header name at `at` (`[A-Za-z0-9-]`, read at most one past PEM_HEADER_NAME_MAX). */
function headerNameEnd(text: string, at: number): number {
	const limit = Math.min(text.length, at + PEM_HEADER_NAME_MAX + 1);
	let index = at;
	while (index < limit && /^[A-Za-z0-9-]$/.test(text.charAt(index))) index += 1;
	return index;
}

/** One armour header `Name: value` at `at`: the index of its line break (real or escaped), or -1. */
function headerLineEnd(text: string, at: number): number {
	const nameEnd = headerNameEnd(text, at);
	const named = nameEnd > at && nameEnd - at <= PEM_HEADER_NAME_MAX;
	if (!named || text.charAt(nameEnd) !== ':') return -1;
	const line = text.slice(nameEnd, nameEnd + PEM_HEADER_LINE_MAX);
	const breaks = ['\n', ...ESCAPED_BREAKS]
		.map((brk) => line.indexOf(brk))
		.filter((index) => index !== -1);
	return breaks.length === 0 ? -1 : nameEnd + Math.min(...breaks);
}

/** Past the armour headers after a BEGIN line (none: `at` itself). */
function skipPemHeaders(text: string, at: number): number {
	let pos = at;
	for (let line = 0; line < PEM_HEADER_LINES_MAX; line += 1) {
		const end = headerLineEnd(text, skipBreaks(text, pos));
		if (end === -1) return pos;
		pos = end;
	}
	return pos;
}

/** The BEGIN at `begin` opens a whole private-key block. */
function isPrivateKeyBlockAt(text: string, begin: number): boolean {
	const armourEnd = privateKeyArmourEnd(text, begin + PEM_BEGIN.length);
	if (armourEnd === -1) return false;
	const bodyStart = skipPemHeaders(text, armourEnd);
	const bodyEnd = skipWhile(text, bodyStart, isPemBodyChar);
	if (bodyEnd - bodyStart < PEM_BODY_MIN || !text.startsWith(PEM_END, bodyEnd)) return false;
	return privateKeyArmourEnd(text, bodyEnd + PEM_END.length) !== -1;
}

export function holdsPrivateKeyBlock(text: string): boolean {
	for (
		let begin = text.indexOf(PEM_BEGIN);
		begin !== -1;
		begin = text.indexOf(PEM_BEGIN, begin + 1)
	) {
		if (isPrivateKeyBlockAt(text, begin)) return true;
	}
	return false;
}

/** The v1 operator config and every copy of it, by the last segment (see the header). */
const LIVE_CONFIG_STEM = 'server_config_api';

/** An env file by its last segment (case-insensitive, swap-stripped): never `.env.example`. */
function isEnvFileName(segment: string): boolean {
	return segment.startsWith('.env') && segment !== '.env.example';
}

/**
 * The credential files a tool writes beside its user's work (review round 2 #7), by STEM and in
 * any letter case: a copy (`.npmrc.bak`, `.pgpass.orig`, `.my.cnf~`) carries the same secret, the
 * reason env files and the v1 config are refused by prefix. `.npmrc` — a registry token;
 * `.netrc` / `_netrc` (Windows), `.git-credentials`, `.pypirc` — passwords for a host;
 * `.pgpass` / `pgpass.conf` (Windows), `.my.cnf` — database passwords; `.htpasswd` — password
 * hashes; `secring.gpg` — a binary PGP secret keyring (no armour to read).
 */
const CREDENTIAL_FILE_STEMS: readonly string[] = [
	'.npmrc',
	'.netrc',
	'_netrc',
	'.git-credentials',
	'.pypirc',
	'.pgpass',
	'pgpass.conf',
	'.my.cnf',
	'.htpasswd',
	'secring.gpg',
];

/**
 * Judged on the normalized name AND on the raw one less a leading dot: an editor names its swap
 * file `.<name>.swp` (`.secring.gpg.swp`), and `_netrc`'s (`._netrc.swp`) starts like an
 * AppleDouble file, so stripping that prefix would eat its `_`.
 */
function isCredentialFileName(path: string): boolean {
	const raw = path.slice(path.lastIndexOf('/') + 1).toLowerCase();
	const names = [normalizedSecretSegment(path), raw.replace(/^\./, '')];
	return CREDENTIAL_FILE_STEMS.some((stem) => names.some((name) => name.startsWith(stem)));
}

/** Named like a secret: the kit's credential names, any env file but the example, any copy of the v1 config. */
export function isShippedSecretName(path: string): boolean {
	const raw = path.slice(path.lastIndexOf('/') + 1);
	if (raw === '.env.example') return false;
	const segment = normalizedSecretSegment(path);
	return (
		isSecretPath(path) ||
		isEnvFileName(segment) ||
		segment.startsWith(LIVE_CONFIG_STEM) ||
		isCredentialFileName(path)
	);
}

/** A long-form DER length: `count` big-endian bytes after `at` (1–4, all present), or null. */
function derLongLength(bytes: Uint8Array, at: number, count: number): number | null {
	if (count === 0 || count > 4 || at + count >= bytes.length) return null;
	return bytes.subarray(at + 1, at + 1 + count).reduce((value, byte) => value * 256 + byte, 0);
}

/** A DER length at `at`: its value and how many bytes it took, or null (definite, ≤ 4 bytes). */
function derLength(bytes: Uint8Array, at: number): { value: number; size: number } | null {
	const first = bytes[at];
	if (first === undefined) return null;
	if (first < 0x80) return { value: first, size: 1 };
	const value = derLongLength(bytes, at, first & 0x7f);
	return value === null ? null : { value, size: (first & 0x7f) + 1 };
}

/** A DER (binary ASN.1) element at `at`: its tag and where its content starts and ends, or null. */
function derElement(
	bytes: Uint8Array,
	at: number,
): { tag: number; start: number; end: number } | null {
	const tag = bytes[at];
	const length = derLength(bytes, at + 1);
	if (tag === undefined || length === null) return null;
	const start = at + 1 + length.size;
	return { tag, start, end: start + length.value };
}

const DER_SEQUENCE = 0x30;
const DER_OID = 0x06;
const DER_BIT_STRING = 0x03;
/** A signed structure's body opens with a version `[0]`, an INTEGER or a SEQUENCE (X.509 cert, CRL, CSR). */
const DER_SIGNED_BODY_TAGS: ReadonlySet<number> = new Set([0xa0, 0x02, DER_SEQUENCE]);

/** `SEQUENCE { SEQUENCE …` — the outer element's first child, when both are SEQUENCEs; else null. */
function firstChildSequence(bytes: Uint8Array): { start: number; end: number } | null {
	const outer = derElement(bytes, 0);
	if (outer?.tag !== DER_SEQUENCE) return null;
	const first = derElement(bytes, outer.start);
	return first?.tag === DER_SEQUENCE ? first : null;
}

/**
 * Is this DER a PUBLIC structure? `SEQUENCE { SEQUENCE { [0]|INTEGER|SEQUENCE … } … }` — a
 * certificate, CRL or request; or `SEQUENCE { SEQUENCE { OID … }, BIT STRING }` — a public key
 * (SubjectPublicKeyInfo). Every private-key form is refused: PKCS#1 / PKCS#8 / SEC1 open the outer
 * SEQUENCE with an INTEGER, an encrypted PKCS#8 follows its algorithm with an OCTET STRING.
 */
function isPublicDer(bytes: Uint8Array): boolean {
	const first = firstChildSequence(bytes);
	if (first === null) return false;
	const inner = bytes[first.start];
	if (inner !== undefined && DER_SIGNED_BODY_TAGS.has(inner)) return true;
	return inner === DER_OID && bytes[first.end] === DER_BIT_STRING;
}

/** A `.der` file (any case) that is not a public structure: a binary key, never shipped. */
function derSecretProblem(path: string, bytes: Uint8Array | null): string | null {
	if (!/\.der$/i.test(path)) return null;
	if (bytes !== null && isPublicDer(bytes)) return null;
	return `'${path}' is a DER file that is not a certificate or a public key (a binary key)`;
}

const PEM_BEGIN_BYTES = Buffer.from(PEM_BEGIN, 'latin1');

/** Holds a PEM private key block. The byte search runs first, so a file with no armour is never decoded. */
export function holdsPrivateKeyBytes(bytes: Uint8Array): boolean {
	const view = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	if (view.indexOf(PEM_BEGIN_BYTES) === -1) return false;
	return holdsPrivateKeyBlock(view.toString('latin1'));
}

/** Why `path` with `bytes` may not be shipped, or null. The sentence names the file. */
export function shippedSecretProblem(path: string, bytes: Uint8Array | null): string | null {
	if (isShippedSecretName(path)) return `'${path}' is named like a credential`;
	if (bytes !== null && holdsPrivateKeyBytes(bytes)) return `'${path}' holds a PEM private key`;
	return derSecretProblem(path, bytes);
}
