/**
 * THE SECRET SHAPE — the definition of "a name that smells like a credential" for
 * the two lanes a code tree travels through (RCY-198):
 *
 *  - the IMAGE lane (`deploy/build_context.ts`) reads it here and denies the shape
 *    at every depth of the Docker build context;
 *  - the TREE-SWAP lane (`code_update.ts`, `refuseUntrackedSecrets`) refuses a swap
 *    that would carry an untracked secret-shaped entry into the backup — today on
 *    its OWN copy of this rule (moving it onto this module is pending in that
 *    file's lane). Until then the two copies are held equal by OUTCOME, not by
 *    import: test/unit/secret_shape_parity_native.test.ts drives the real refusal
 *    over a corpus that reaches past this list.
 *
 * The two must agree or one of them is a hole: `server.KEY` refused by one lane and
 * shipped by the other is exactly that. A key/certificate EXTENSION matches in any
 * letter case (Windows certificate exports write `BACKUP.PFX`); the `certs`
 * directory and the `.env*` name are exact, as the tree-swap lane has always judged
 * them. Docker's ignore matcher is case-SENSITIVE, so the image lane spells each
 * extension as per-letter classes (`caseFoldedGlob`) — derived from the list
 * below, never hand-written. Pure: no imports, so host tooling can load it.
 */

/** Key and certificate extensions, lower case (matched in any case). */
export const SECRET_KEY_EXTENSIONS: readonly string[] = ['pem', 'key', 'crt', 'cer', 'p12', 'pfx'];

/** A key/certificate file name, any letter case (a STATIC literal — the ReDoS lint
 * judges no dynamic pattern; held equal to SECRET_KEY_EXTENSIONS by
 * test/unit/build_context_secret_tripwire.test.ts). */
export const SECRET_LIKE_NAME = /\.(pem|key|crt|cer|p12|pfx)$/i;

/** The directory name that holds certificates and keys (exact). */
export const SECRET_DIRECTORY_NAME = 'certs';

/** The env-file prefix (exact): `.env`, `.env.local`, `.env.production` … */
export const SECRET_ENV_PREFIX = '.env';

/** Does ONE path segment have the secret shape? */
export function isSecretShapedName(name: string): boolean {
	return (
		SECRET_LIKE_NAME.test(name) ||
		name === SECRET_DIRECTORY_NAME ||
		name.startsWith(SECRET_ENV_PREFIX)
	);
}

/**
 * The case-folded spelling of one extension for a CASE-SENSITIVE glob matcher
 * (Docker's .dockerignore): every letter becomes `[xX]`, every other character
 * stays itself — `pem` → `[pP][eE][mM]`, `p12` → `[pP]12`.
 */
export function caseFoldedGlob(extension: string): string {
	let glob = '';
	for (const char of extension) {
		const lower = char.toLowerCase();
		const upper = char.toUpperCase();
		glob += lower === upper ? char : `[${lower}${upper}]`;
	}
	return glob;
}
