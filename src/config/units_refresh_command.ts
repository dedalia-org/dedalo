/**
 * THE ROOT COMMAND THAT RE-RENDERS A PRODUCTION INSTANCE'S UNITS (RCD-04, owner
 * ruling 2026-11-28 option 1) — the ONE spelling every emitter names: the
 * writable-roots manifest (install/host/systemd/render.ts), the engine's boot
 * refusal (writable_roots.ts), the update run's host_units offer
 * (update/run/host_units.ts → verify.ts), the sibling law's remedies
 * (install/host/production/units.ts) and the docs.
 *
 *   sudo sh install.sh --release "$URL" --release-sha256 "$SHA" -- --route production --instance <i> --refresh-units
 *
 * WHY THIS SHAPE. Root must never execute a file the instance's service user
 * can replace (layout.ts F2/Q4). The instance dir (`<install_dir>`, the tree
 * included) is the service user's: a command that ran `<tree>/scripts/…` as
 * root was a service-user → root escalation (RCD-04). The installer's verb runs
 * ONLY the release install.sh verified against `--release-sha256` and staged
 * root-owned under /var/lib/dedalo-install/release/<sha256>/ — the verb refuses
 * any other tree (host/production/refresh_units_verb.ts).
 *
 * WHY `$URL` / `$SHA` AND NEVER A FILLED-IN VALUE. Everything the engine could
 * fill them from — its tree, its install stamp, its `.env` — is the service
 * user's to write: a compromised engine would hand root an archive of its own.
 * The operator takes both from the official code server (the archive of the
 * release the instance runs, its sha256 from `<archive>.sha256`, compared with
 * the release listing — docs/install/index.md "Get Dédalo"); the recipe says so.
 * Quoted shell variables, never `<placeholders>`: a pasted `<x>` is a shell
 * redirection, a pasted unset `"$URL"` is an empty argument the verb refuses.
 *
 * LEAF: no imports — the config layer, the root installer and the update run
 * all read it (install_host_privilege_tripwire keeps host/ off the server's closure).
 * Gate: operator_sudo_commands_tripwire.
 */

/**
 * THE BOOTSTRAP RULE (owner 2026-11-28, "keep as-is, exempt"): `sudo sh install.sh …`
 * names the bootstrap RELATIVELY, so every text that prints such a spelling also
 * says WHICH install.sh — never the instance tree's own copy (its service user can
 * rewrite it, and root would run it). Gate: operator_sudo_commands_tripwire.
 */
export const BOOTSTRAP_RULE =
	'`install.sh` is a copy you downloaded, never the one inside the instance folder.';

/** The installer flag of the verb (install_plan.ts INSTALL_CLI_FLAGS). */
export const REFRESH_UNITS_FLAG = '--refresh-units';

/** The verb for one instance (`instance` as given — the `<i>` placeholder when the caller cannot tell it). */
export function unitsRefreshCommand(instance: string): string {
	return `sudo sh install.sh --release "$URL" --release-sha256 "$SHA" -- --route production --instance ${instance} ${REFRESH_UNITS_FLAG}`;
}

/** Where `$URL` and `$SHA` come from — said beside every offer of the verb. */
export const UNITS_REFRESH_RECIPE =
	'URL is the release archive of the version this instance runs, from the official code server (https://master7.dedalo.dev/dedalo/install/code/<X.Y.Z>/<release>.zip); SHA=$(curl -fsSL --proto =https "$URL.sha256" | cut -c1-64), compared with the release listing on GitHub; install.sh is a copy you downloaded (the archive carries it), never one inside the instance folder';

/** The verb and its recipe, as one clause of a sentence. */
export function unitsRefreshClause(instance: string): string {
	return `${unitsRefreshCommand(instance)} (${UNITS_REFRESH_RECIPE})`;
}
