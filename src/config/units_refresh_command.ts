/**
 * THE ROOT COMMAND THAT RE-RENDERS A PRODUCTION INSTANCE'S UNITS (RCD-04, owner
 * ruling 2026-11-28 option 1) — the ONE spelling every emitter names: the
 * writable-roots manifest (install/host/systemd/render.ts), the engine's boot
 * refusal (writable_roots.ts), the update run's host_units offer
 * (update/run/host_units.ts → verify.ts), the sibling law's remedies
 * (install/host/production/units.ts) and the docs.
 *
 *   sudo sh install.sh --release "$URL" --release-sha256 "$SHA" -- --route production --instance <i> --refresh-units  # <BOOTSTRAP_RULE>
 *
 * The verb IS a production bootstrap line, so it always carries the rule
 * (tenth review #1): `unitsRefreshCommand` as its trailing shell comment,
 * `unitsRefreshClause` through the recipe that ends with it. No emitter gets the
 * bare verb.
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

/**
 * THE INSTALLER BOOTSTRAP DOOR (RCD-04, ninth review): the ONE literal that spells the
 * installer's command. Every line the engine, the installer or a script prints that
 * names it is built here — a production one ALWAYS with `BOOTSTRAP_RULE` — and no other
 * string literal under src/, scripts/, tools/ or the client may hold the spelling
 * (operator_sudo_commands_tripwire's literal census).
 */
const INSTALLER = 'sh install.sh';

/**
 * The sha256 of the release this module runs from, when `install.sh --release` staged it
 * (`<cache>/release/<sha256>/tree/…`); null in a checkout and in an installed instance.
 */
function stagedReleaseSha(dir: string): string | null {
	return /\/release\/([0-9a-f]{64})\/tree\//.exec(dir)?.[1] ?? null;
}
const STAGED_SHA = stagedReleaseSha(import.meta.dir);

/**
 * What `$URL` stands for in a line printed from a staged release, or null. The downloaded
 * install.sh has no release beside it, so a line without `--release` stops there (VM F15).
 */
export const STAGED_RELEASE_NOTE =
	STAGED_SHA === null
		? null
		: 'URL is the release archive this run was started with: its address, or the path of the file.';

/** The installer and its arguments: with the release it was started from, unless they name one. */
function withArgs(args: string): string {
	const release =
		STAGED_SHA === null || args.startsWith('--release ')
			? ''
			: `--release "$URL" --release-sha256 ${STAGED_SHA}`;
	return [INSTALLER, release, args].filter((part) => part !== '').join(' ');
}

/** The rule as a production line's trailing shell comment (the line stays pasteable). */
const RULE_COMMENT = `  # ${BOOTSTRAP_RULE}`;

/** A production (root) command LINE: `sudo sh install.sh <args>`, the rule as its trailing shell comment. */
export function bootstrapCommand(args = ''): string {
	return `sudo ${withArgs(args)}${RULE_COMMENT}`;
}

/** The production (root) bootstrap named at the END of a sentence: `sudo sh install.sh <args> — <rule>`. */
export function bootstrapMention(args = ''): string {
	return `sudo ${withArgs(args)} — ${BOOTSTRAP_RULE}`;
}

/** A docker / trial installer command: the operator's own account, never root (so no rule). */
export function installerCommand(args = ''): string {
	return withArgs(args);
}

/** The installer command of a route: root's bootstrap on production, the operator's own otherwise. */
export function routeInstallerCommand(route: string, args = ''): string {
	return route === 'production' ? bootstrapCommand(args) : installerCommand(args);
}

/** The installer flag of the verb (install_plan.ts INSTALL_CLI_FLAGS). */
export const REFRESH_UNITS_FLAG = '--refresh-units';

/**
 * THE ONE-MACHINE PUBLICATION-HOST VERB (RCX-078, owner ruling 2026-12-10): the publication host's
 * agent installed from the SAME verified, root-owned release stage, never from the work system's
 * tree (host/production/publication_host_verb.ts). Its flags after `--`: this flag and the
 * instance, then `--draft <file>` and, when the registry name is not the instance,
 * `--pair-name <name>`.
 */
export const PUBLICATION_HOST_FLAG = '--publication-host';

/** The bootstrap the one-machine steps take out of the CHECKED release archive (never the instance tree's). */
export const ONE_MACHINE_INSTALLER = '/root/dedalo-install.sh';

/**
 * The verb's command LINE, the last of the panel's one-machine steps (publication_host/
 * one_machine_steps.ts), typed in a ROOT shell: so no `sudo`, and no BOOTSTRAP_RULE — the
 * bootstrap is named by its absolute path, a copy the step before took out of the archive it had
 * just checked. `archive` is that archive's path; its sha256 is read from the file published
 * beside it. Every value reaches the shell as given: the emitter passes words its own grammar
 * proved plain (the instance and registry-name patterns, the release grammar).
 */
export function publicationHostCommand(
	instance: string,
	draftFile: string,
	archive: string,
	pairName: string | null = null,
): string {
	const pair = pairName === null ? '' : ` --pair-name ${pairName}`;
	return `sh ${ONE_MACHINE_INSTALLER} --release ${archive} --release-sha256 "$(cut -c1-64 ${archive}.sha256)" -- ${PUBLICATION_HOST_FLAG} ${instance} --draft ${draftFile}${pair}`;
}

/** The verb's arguments for one instance (`instance` as given — the `<i>` placeholder when the caller cannot tell it). */
function verbArgs(instance: string): string {
	return `--release "$URL" --release-sha256 "$SHA" -- --route production --instance ${instance} ${REFRESH_UNITS_FLAG}`;
}

/** The verb for one instance, as a command LINE: always with the rule (its trailing comment). */
export function unitsRefreshCommand(instance: string): string {
	return bootstrapCommand(verbArgs(instance));
}

/** Where `$URL` and `$SHA` come from — said beside every offer of the verb (the bootstrap rule its last words). */
export const UNITS_REFRESH_RECIPE = `URL is the release archive of the version this instance runs, from the code server it updates from (CODE_SERVERS in its private/.env: https://<code server>/dedalo/install/code/<X.Y.Z>/<release>.zip); SHA=$(curl -fsSL --proto =https "$URL.sha256" | cut -c1-64), compared with the release listing on GitHub; ${BOOTSTRAP_RULE}`;

/** The verb and its recipe (the rule its last words), as one clause of a sentence. */
export function unitsRefreshClause(instance: string): string {
	return `sudo ${withArgs(verbArgs(instance))} (${UNITS_REFRESH_RECIPE})`;
}

/**
 * An offered verb LINE (`unitsRefreshCommand`'s) as a clause: its rule comment
 * becomes the recipe, which ends with the rule — never the rule twice.
 */
export function unitsRefreshClauseOf(command: string): string {
	const bare = command.endsWith(RULE_COMMENT) ? command.slice(0, -RULE_COMMENT.length) : command;
	return `${bare} (${UNITS_REFRESH_RECIPE})`;
}
