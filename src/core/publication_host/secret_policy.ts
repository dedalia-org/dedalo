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
 *   - its BYTES (`holdsPrivateKeyBytes`): a PEM private key with a body, whatever the name.
 *
 * WHY A POLICY AND NOT A LIST OF PATHS. The API tree's census leaves out the EXACT basenames
 * `.env` and `server_config_api.php` (publication_manifest.ts, bound to the ignore files) — a
 * tolerance rule, not a secret rule. A verified release never meets anything else: its tree is a
 * git archive. An unreleased build ships the tree AS IT STANDS (WC-2026-11-29), so an operator's
 * `v2/.env.bak` or a key dropped beside the code would have been hashed, packed and installed on
 * the publication (DMZ) machine. A refusal names every offending file; nothing is built.
 *
 * Pure (no I/O). `isSecretPath` / `holdsPrivateKeyBlock` keep the exact semantics their
 * retired regexes had (redos_timing_proofs_ops_native holds them equal).
 */

import { isRegexWhitespace } from '../concepts/linear_text.ts';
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
 */
const SECRET_NAME_SEGMENT =
	/^(?:\.env(?:\.[^/]*)?|id_(?:rsa|ecdsa|ed25519)[^/]*|SERVICE_TOKEN|credentials)$/;
const SECRET_KEY_FILE_SEGMENT = /\.(?:pem|key|p12|pfx|jks)$/i;

export function isSecretPath(path: string): boolean {
	const segment = path.slice(path.lastIndexOf('/') + 1);
	const named = SECRET_NAME_SEGMENT.test(segment) || SECRET_KEY_FILE_SEGMENT.test(segment);
	return named && segment !== '.env.example';
}

/**
 * A PEM private key WITH a body (a code constant naming the armour line has
 * none): `-----BEGIN <label>PRIVATE KEY-----`, ≥ 64 base64/whitespace
 * characters, `-----END <label>PRIVATE KEY-----` — the retired regex
 * `/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----\s*[A-Za-z0-9+/=\s]{64,}-----END [A-Z0-9 ]*PRIVATE KEY-----/`
 * as one walk (its `{64,}` could not be proven in the W3 ReDoS lint's budget).
 * The label and body classes hold no `-`, so each run is read whole and the
 * next armour must start where it stops; a failed BEGIN leaves no later BEGIN
 * inside the runs it read, so the walk is linear.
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
	return /^[A-Za-z0-9+/=]$/.test(char) || isRegexWhitespace(char);
}

/** `<label>PRIVATE KEY-----` at `at` (the label `[A-Z0-9 ]*`) — the index past it, or -1. */
function privateKeyArmourEnd(text: string, at: number): number {
	const labelEnd = skipWhile(text, at, isPemLabelChar);
	const named = text.slice(at, labelEnd).endsWith(PEM_KEY_LABEL_END);
	return named && text.startsWith(PEM_DASHES, labelEnd) ? labelEnd + PEM_DASHES.length : -1;
}

/** The BEGIN at `begin` opens a whole private-key block. */
function isPrivateKeyBlockAt(text: string, begin: number): boolean {
	const bodyStart = privateKeyArmourEnd(text, begin + PEM_BEGIN.length);
	if (bodyStart === -1) return false;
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

/** An env file by its last segment: `.env`, `.env.<x>`, `.env~`, `.envrc` … never `.env.example`. */
function isEnvFileName(segment: string): boolean {
	return segment.startsWith('.env') && segment !== '.env.example';
}

/** Named like a secret: the kit's credential names, any env file but the example, any copy of the v1 config. */
export function isShippedSecretName(path: string): boolean {
	const segment = path.slice(path.lastIndexOf('/') + 1);
	return isSecretPath(path) || isEnvFileName(segment) || segment.startsWith(LIVE_CONFIG_STEM);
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
	return null;
}
