/**
 * persist_config (PHP installer_setup_manager / installer_config_persistor), the
 * terminal installer's `.env` writer (core/install/step_runs.ts). Writes
 * ../private/.env with the catalog's canonical key names (DB_NAME, ENTITY, … —
 * never a PHP_KEY_ALIASES fallback spelling; install_plan.ts) via an atomic,
 * power-cut-durable two-phase commit, and records the install state (`terminal_installing`).
 *
 * IT MINTS NO SECRET (RCY-184). It used to generate DEDALO_SALT_STRING and tell
 * the operator to safeguard it, but no v7 code reads that key: passwords are
 * Argon2id hashes with their per-password salt embedded (security/password_hash.ts),
 * and v6's key only ever seeded a session token (config/migration_map.ts: DROPPED).
 * A prior .env that carries it keeps the line VERBATIM among the preserved keys
 * (retired: never required, never regenerated); every key this writer OWNS is a
 * config-catalog key (gate: test/unit/install_env_catalog_native.test.ts).
 */

import { chmodSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { formatEnvValue, PHP_KEY_ALIASES } from '../../config/env.ts';
import { DedaloError } from '../errors/index.ts';
import { DirectoryBarrier, syncCreatedLevels, writeFileDurably } from '../files/durable.ts';
import { setServerState } from '../resolve/server_state.ts';
import { configCarried } from './existing_project.ts';
import { buildInstallPlan } from './install_plan.ts';
import { resolvePlanCatalog } from './ontology_catalog.ts';
import type { HierarchyDependency, OntologyCatalog } from './ontology_choice.ts';
import { installPrivateDir, SAMPLE_ENV_PATH } from './paths.ts';
import { readPriorEnv } from './prior_env.ts';
import type { ProjectConfig } from './project_config.ts';
import { refuseInstall, refuseInstallOnFailure } from './refuse.ts';
import { assertStateInPrivateDir } from './state_path_guard.ts';

/**
 * The existing .env's assignment lines, VERBATIM and in file order.
 *
 * Kept raw (not re-quoted from the parsed value) so a preserved key round-trips
 * byte-for-byte: an operator's line may use quoting envQuote never writes (single
 * quotes, a backslash before something other than `"`), and re-emitting its
 * parsed value would normalize it.
 */
function existingEnvAssignments(): { key: string; line: string }[] {
	const path = join(installPrivateDir(), '.env');
	if (!existsSync(path)) return [];
	try {
		const assignments: { key: string; line: string }[] = [];
		for (const rawLine of readFileSync(path, 'utf8').split('\n')) {
			const line = rawLine.trim();
			if (line.length === 0 || line.startsWith('#')) continue;
			const eq = line.indexOf('=');
			if (eq <= 0) continue;
			// The key TRIMMED, exactly as parseEnvFile reads it: an operator's `DEDALO_HOST =x`
			// is the key DEDALO_HOST, so it is owned (dropped) like any other spelling —
			// untrimmed it survived beside the plan's new line, and the later line won.
			assignments.push({ key: line.slice(0, eq).trim(), line });
		}
		return assignments;
	} catch {
		return [];
	}
}

/**
 * Quote a value for the .env file when it needs it (spaces/quotes/backslash/empty).
 *
 * TWO READERS may read the line: the engine (parseEnvFile; the backup scripts read by the
 * same grammar) and systemd's EnvironmentFile=, in the backup unit of a host whose units
 * were not re-rendered since 2026-12-26. systemd drops an UNQUOTED backslash
 * (`ab\cd` → `abcd`, RDA-747: the backup's password was another one); between single
 * quotes both read every character as itself.
 *
 * A `.env` is LINE-BASED, so a CR/LF inside a value cannot be represented —
 * quoting does not help, the parser still splits on the newline and reads the
 * tail as a SEPARATE `KEY=value` line. That is arbitrary-key injection
 * (OPS-02, 2026-07-28 audit): an answer carrying
 * `foo\nDEDALO_BINARY_BASE=/tmp/evil` would inject a spawned-binary redirect.
 * No legitimate answer contains a newline or NUL, so REFUSE it (fail loud)
 * rather than emit a corrupt/injected file.
 */
export function envQuote(value: string): string {
	if (/[\r\n\0]/.test(value)) {
		throw new DedaloError('install.invalid_input', {
			message: 'install: configuration value contains an illegal control character',
			publicMessage: 'A submitted configuration value contains an illegal control character',
		});
	}
	if (value === '') return '""';
	if (value.includes('\\') && !value.includes("'")) return `'${value}'`;
	if (/[\s"'#=\\]/.test(value)) return `"${value.replace(/"/g, '\\"')}"`;
	return value;
}

/** The caller's already-resolved catalog, else the one the answers need (undefined = vendored suffices). */
function planCatalog(
	answers: Record<string, unknown>,
	prior: Readonly<Record<string, string>>,
	given: OntologyCatalog | undefined,
): Promise<OntologyCatalog | undefined> {
	return given === undefined ? resolvePlanCatalog(answers, prior) : Promise.resolve(given);
}

/** The ontology extension keys of the step's answer. */
function ontologyOutcome(
	plan: ReturnType<typeof buildInstallPlan>,
): Pick<
	PersistConfigResult,
	'ontology_install' | 'active_ontology_tlds' | 'hierarchy_dependencies' | 'warnings'
> {
	return {
		ontology_install: (plan.ontologyRequest?.items ?? []).map((item) => item.tld),
		active_ontology_tlds: [...plan.activeOntologyTlds],
		// Only the installable ones: the installer's thesaurus question pre-ticks them
		// all (a mandatory one marked strongly recommended, still declinable — owner
		// decision 2026-10-10); one without a hierarchy.json entry is already a plan
		// warning, never a refusal.
		hierarchy_dependencies: plan.hierarchyDependencies.filter((item) =>
			plan.hierarchies.includes(item.tld),
		),
		warnings: [...plan.warnings],
	};
}

/** The step's answer on the ONLY path that returns: written (every refusal throws). */
export interface PersistConfigResult {
	ok: true;
	msg: string;
	/** The domain ontologies the install will stage + import, deps first. */
	ontology_install: string[];
	/** The ACTIVE_ONTOLOGY_TLDS written (core + that order). */
	active_ontology_tlds: string[];
	/**
	 * The vendored thesauri the installed ontologies declare (hierarchy60
	 * `main: 'hierarchy1'`), every one offered pre-ticked at install_hierarchies;
	 * a `mandatory` one is strongly recommended — declining it is a warning.
	 */
	hierarchy_dependencies: HierarchyDependency[];
	/** Non-blocking plan warnings (e.g. an ontology whose dependencies are not declared). */
	warnings: string[];
}

type InstallPlan = ReturnType<typeof buildInstallPlan>;

/** The plan's .env sections as lines: a header, then each section's comment and entries. */
function renderPlanEnvLines(plan: InstallPlan): string[] {
	const lines: string[] = ['# Dédalo TS server configuration — written by the installer (DEC-19).'];
	for (const section of plan.env) {
		lines.push('', section.comment, ...section.entries.map(renderEnvEntry));
	}
	return lines;
}

/** One `KEY=value` line: a RAW entry verbatim, every other value quoted. */
function renderEnvEntry(item: InstallPlan['env'][number]['entries'][number]): string {
	// A carried value can hold anything a .env line can: written so that it reads back exactly.
	if (item.carried === true) return `${item.key}=${formatEnvValue(item.value)}`;
	return `${item.key}=${item.raw ? item.value : envQuote(item.value)}`;
}

/** The keys this run owns: the plan's canonical keys plus their PHP_KEY_ALIASES spellings. */
function ownedEnvKeys(planKeys: readonly string[]): Set<string> {
	const owned = new Set(planKeys);
	for (const key of planKeys) {
		const alias = PHP_KEY_ALIASES[key];
		if (alias !== undefined) owned.add(alias);
	}
	return owned;
}

/** Write ../private/.env atomically with 0700 dir / 0600 file modes. */
function writeEnvFileDurably(body: string): void {
	try {
		const dir = installPrivateDir();
		syncCreatedLevels(dir, mkdirSync(dir, { recursive: true, mode: 0o700 }));
		// SEC7-227: tighten pre-existing privateDir as well (mkdirSync ignores mode if it already exists).
		chmodSync(dir, 0o700);
		const target = join(dir, '.env');
		const barrier = new DirectoryBarrier();
		if (existsSync(target)) {
			writeFileDurably(join(dir, `.env.bak.${Date.now()}`), readFileSync(target), {
				mode: 0o600,
				barrier,
			});
		}
		writeFileDurably(target, body, { mode: 0o600, barrier });
		barrier.flush();
		// EXPLICIT ON THE TARGET, not inherited from the staged file (P2-15 /
		// OPS-14). The temp is created 0600 today, so this is belt and braces for
		// THIS path — but it is also the one line that repairs an install
		// predating the 0600 change, whose .env keeps whatever mode it was
		// created with until something re-chmods it. This file holds the database
		// password and the session secret.
		chmodSync(target, 0o600);
	} catch (error) {
		throw refuseInstallOnFailure('install.step_failed', 'Failed to write ../private/.env', error);
	}
}

/** Refuse, before any write, a plan no working .env can be written from. */
function refuseUnusablePlan(plan: InstallPlan, projectConfig: ProjectConfig | undefined): void {
	// Its entity and languages are nowhere else: an .env without them could not start.
	if (configCarried(plan.answers) && projectConfig === undefined) {
		refuseInstall('install.invalid_input', "the project's own settings were not read");
	}
	if (plan.errors.length > 0) {
		refuseInstall('install.invalid_input', `Install answers invalid: ${plan.errors.join('; ')}`);
	}
}

/** Write ../private/.env + state from the installer's answers. */
/*
 * COVERAGE-EXEMPT (coverage plan §5.2; reason registered in
 * engineering/crap_coverage_exempt.json): a ONE-SHOT install procedure that
 * MUTATES THE MACHINE — config files, a database restore, root credentials, a
 * 126 MB hierarchy import, or a process restart. Blocked by DANGER, not by
 * fixture: the hermetic logic in the same subsystem (deriveLangConfig,
 * resolvePgBinary, the hierarchy_meta readers) IS gated
 * (test/unit/tier1_install_native.test.ts).
 */
export async function persistConfig(
	o: Record<string, unknown>,
	options: { ontologyCatalog?: OntologyCatalog; projectConfig?: ProjectConfig } = {},
): Promise<PersistConfigResult> {
	// B14 at the DOOR, before any write: .env goes to installPrivateDir(), the
	// install status to statePath(). Redirecting only the first would mark the
	// LIVE installation unfinished (state_path_guard.ts).
	assertStateInPrivateDir();
	const prior = await readPriorEnv();
	// OPS-04 (2026-07-28 audit): DEDALO_DIFFUSION_INTERNAL_TOKEN is NO LONGER
	// minted. The TS engine removed the diffusion socket + internal-token control
	// plane (see diffusion_bridge/diffusion_delete.ts) — the whole diffusion API
	// runs behind the normal dispatch gates now — so writing a fresh secret here
	// only left a weak, never-verified token sitting in every install's .env.
	// RCY-184: DEDALO_SALT_STRING likewise — no v7 reader (see the header).

	// THE PLAN (install_plan.ts) owns the answers → .env mapping, its defaults and
	// its section order — the CLI renders the SAME plan, so the two front ends
	// cannot drift (install_plan_parity_tripwire). An unusable answer set (an
	// unusable language selection, a missing database name, an unvendored
	// thesaurus) REFUSES here, before any write: a fresh install MUST write the
	// four mandatory lang keys or the post-restart boot crash-loops. The prior
	// values feed the update-server PRESERVE rule (a re-run keeps a non-empty
	// custom list — mirrors — but an earlier air-gapped `[]` yields to `official`).
	// The ONTOLOGY CATALOG the choice needs (a non-vendored TLD: the configured
	// server's manifest; ontology_catalog.ts) is the caller's when it already
	// resolved one (the CLI — fetched once), else resolved here: the closure over
	// its declared dependencies decides ACTIVE_ONTOLOGY_TLDS. A source that cannot
	// be read refuses here too, before any write.
	const ontologyCatalog = await planCatalog(o, prior, options.ontologyCatalog);
	const { projectConfig } = options;
	const plan = buildInstallPlan(o, { priorEnv: prior, ontologyCatalog, projectConfig });
	refuseUnusablePlan(plan, projectConfig);

	// Rendered with the plan's canonical key names. A RAW
	// entry (the JSON-shaped lang and server-list keys) is written verbatim —
	// readable as-is by every .env reader, not only parseEnvFile (which since
	// 2026-10-11 does unescape envQuote's \").
	const lines = renderPlanEnvLines(plan);

	// NEVER DELETE BY OMISSION. This writer rebuilds .env from the answers, so
	// every key they do not carry used to vanish on save — and a re-run INVITES a
	// re-save (the retired browser wizard walked the config steps again from an
	// empty cfg on every reload). Observed twice on 2026-07-12: re-saving with the optional
	// Diffusion step untouched silently deleted all 8 DEDALO_DIFFUSION_* keys,
	// including the generated DEDALO_DIFFUSION_INTERNAL_TOKEN — a secret shown
	// once and then unrecoverable. Operator-appended keys (../private/.env is
	// append-only by project rule: MEDIA_DEV_ROUTE_ENABLED, DEDALO_SESSION_DB_PATH,
	// DB_POOL_MAX, …) died the same way.
	//
	// So: this run OWNS the keys it assigns; every other key already in the file is
	// carried over verbatim. Turning Diffusion OFF therefore no longer erases its
	// credentials — disabling it is an explicit .env edit (DEDALO_DIFFUSION_NATIVE),
	// never a side effect of not re-typing an answer. Gate:
	// test/unit/install_persist_config.test.ts ('never deletes a key by omission').
	//
	// ONE VALUE, ONE NAME. The plan writes canonical spellings (DB_NAME, ENTITY, …);
	// a .env written by an earlier installer, or carried over from PHP, holds the
	// same value under the PHP_KEY_ALIASES fallback spelling (DEDALO_DATABASE_CONN,
	// DEDALO_ENTITY, …). The run owns that spelling too: carrying it over would
	// leave a stale second copy that readEnv merely happens to rank lower. Gate:
	// test/unit/install_persist_config.test.ts ('drops the legacy alias line').
	const owned = ownedEnvKeys(plan.envKeys);
	const preserved = existingEnvAssignments().filter((entry) => !owned.has(entry.key));
	if (preserved.length > 0) {
		lines.push(
			'',
			'# --- Preserved from the previous .env (not managed by the installer) ---',
			...preserved.map((entry) => entry.line),
		);
	}

	const body = `${lines.join('\n')}\n`;

	// Atomic AND DURABLE (cross-ops:r0, 2026-10-21), through the durability
	// kernel (core/files/durable.ts): private dir 0700 (its new levels' entries
	// fsynced), the existing .env backed up BY COPY (its own temp + fsync), then
	// the new body written to a 'wx' temp sibling, fsynced, renamed OVER .env,
	// and the directory fsynced once for both names. The target is never absent
	// (2026-10-11: a resumable install finds either the old file or the new one),
	// and now that holds across a POWER CUT too, not only a process kill: the
	// executor checkpoints this step through an fsynced state file, so the .env
	// it vouches for — the only home of the database
	// password — must be on disk before this returns. A failed write removes its
	// own temp: no staged copy of the secrets is left behind.
	// Gate: test/unit/install_persist_config_durability.test.ts.
	writeEnvFileDurably(body);

	// Drop the key census next to the .env the operator just wrote. Before this, every
	// "see ../private/sample.env" in the docs and in four runtime error messages pointed
	// at a file that DID NOT EXIST — the renderer was PHP machinery that was never ported.
	//
	// Four deliberate properties:
	//   0644, not 0600  — it is a documented template with no secrets in it (only
	//                     placeholders). The private dir is 0700, so it is still not
	//                     world-reachable.
	//   copy, not render — the artifact is generated at commit time and gated byte-for-byte
	//                     by config_docs_tripwire. Rendering here would drag the catalog
	//                     into the install path and give a render bug a way to touch an
	//                     install.
	//   durable write   — the .env's door (temp + fsync + rename + dir fsync): a
	//                     half-written census is impossible.
	//   FAIL-SOFT       — a missing or unreadable template must NEVER block an install.
	//                     This is the one place we deliberately swallow an error, so it is
	//                     stated rather than left as a bare catch.
	try {
		const target = join(installPrivateDir(), 'sample.env');
		writeFileDurably(target, readFileSync(SAMPLE_ENV_PATH), { mode: 0o644 });
		chmodSync(target, 0o644); // explicit: the umask must not decide it
	} catch (error) {
		console.warn(`[install] sample.env census not written: ${(error as Error).message}`);
	}

	setServerState({
		// Unfinished until install_finish seals it: a server started before then
		// refuses to boot (src/config/install_state.ts notInstalledRefusal).
		install_status: 'terminal_installing',
		information: plan.answers.information || undefined,
		info_key: plan.answers.info_key || undefined,
	});

	return {
		ok: true,
		msg: 'Configuration saved.',
		...ontologyOutcome(plan),
	};
}
