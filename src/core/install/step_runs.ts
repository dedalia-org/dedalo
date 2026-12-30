/**
 * THE STEP RUNS — the `run` half of every install step (install_plan.ts
 * INSTALL_STEP_IDS → the engine call that performs it). The terminal executor
 * reaches them through the ONE step table (steps.ts, whose every `run` IS the
 * entry here) and adds its executor-only policy (accept, verify, undo).
 *
 * Kept apart from steps.ts: the run bodies read nothing themselves — every step
 * module is imported lazily — while the policy half reads the run files.
 */

import type { LegacyKeyMaterial } from '../security/legacy_password.ts';
import { mediaInPlace } from './existing_project.ts';
import type { InstallRoute, InstallStepId } from './install_plan.ts';
import type { OntologyCatalog, OntologyInstallRequest } from './ontology_choice.ts';
import type { ProjectConfig } from './project_config.ts';
import type { ProjectMediaPlace } from './project_media.ts';

/** Where a route keeps an existing project's media (default: a folder this account alone uses). */
const MEDIA_PLACE: Readonly<Partial<Record<InstallRoute, ProjectMediaPlace>>> = {
	production: 'served',
	docker: 'volume',
};

/** What a step's `run` needs — the answers plus the per-step extras. */
export interface InstallStepInputs {
	/** The plan's answers + its secrets, in memory only. */
	readonly posted: Readonly<Record<string, unknown>>;
	/** check_directories: create the missing directories (the installer's create pass). */
	readonly createDirectories: boolean;
	/** persist_config: the already-resolved catalog (fetched once). */
	readonly ontologyCatalog?: OntologyCatalog;
	/** stage_ontologies: what to stage (required there). */
	readonly ontologyRequest?: OntologyInstallRequest;
	/** install_hierarchies: the thesauri to import (required there). */
	readonly hierarchies?: readonly string[];
	/** The audited actor: -1 (the terminal installer). */
	readonly actorUserId: number;
	/** set_root_pw. */
	readonly rootPassword?: string;
	/**
	 * install_db_from_default_file: the terminal install's id — the seed is
	 * STAMPED with it and a database carrying it is completed instead of refused
	 * (db_restore.ts installDbFromSeedForInstall). Without it the restore refuses
	 * any seeded database.
	 */
	readonly installId?: string;
	/** backup_project_database: the backup's file name (project_database.ts projectBackupName). */
	readonly projectBackup?: string;
	/** An existing project's own settings, while a step still needs them (project_config.ts). */
	readonly projectConfig?: ProjectConfig;
	/** migrate_passwords: what v6 encrypted its passwords with; null = not known. */
	readonly legacyKey?: LegacyKeyMaterial | null;
}

/** A step's raw engine outcome; `ok`/`msg` are what the executor reads. */
export interface StepRawOutcome {
	ok: unknown;
	msg?: string;
	[extra: string]: unknown;
}

/** EXHAUSTIVE over InstallStepId: a new step id fails to compile until it has a run. */
export const STEP_RUNS: {
	readonly [K in InstallStepId]: (inputs: InstallStepInputs) => Promise<StepRawOutcome>;
} = Object.freeze({
	test_db_connection: async (inputs) => {
		const { testDbConnection } = await import('./db_probe.ts');
		return { ...(await testDbConnection({ ...inputs.posted })) };
	},
	test_diffusion_connection: async (inputs) => {
		const { testDiffusionConnection } = await import('./db_probe.ts');
		return { ...(await testDiffusionConnection({ ...inputs.posted })) };
	},
	test_mailer_connection: async (inputs) => {
		const { testMailerConnection } = await import('./mailer_probe.ts');
		return { ...(await testMailerConnection({ ...inputs.posted })) };
	},
	install_dev_dependencies: async () => {
		const { installDevDependencies } = await import('./dev_dependencies.ts');
		return { ...(await installDevDependencies()) };
	},
	dev_tls_certificate: async (inputs) => {
		const { devStepTarget, ensureDevCertificate } = await import('./dev_tls.ts');
		return { ...ensureDevCertificate(devStepTarget(inputs.posted)) };
	},
	dev_trust_ca: async (inputs) => {
		const { trustDevAuthorityOnMachine } = await import('./dev_trust.ts');
		const { devTlsDir } = await import('./paths.ts');
		return { ...(await trustDevAuthorityOnMachine(devTlsDir(), inputs.installId ?? null)) };
	},
	persist_config: async (inputs) => {
		const { persistConfig } = await import('./config_persist.ts');
		return {
			...(await persistConfig(
				{ ...inputs.posted },
				{ ontologyCatalog: inputs.ontologyCatalog, projectConfig: inputs.projectConfig },
			)),
		};
	},
	check_directories: async (inputs) => {
		const { checkDirectories } = await import('./directories.ts');
		const { posted } = inputs;
		return {
			...checkDirectories({
				create: inputs.createDirectories,
				...(mediaInPlace(posted)
					? { projectMedia: MEDIA_PLACE[posted.route as InstallRoute] ?? 'folder' }
					: {}),
			}),
		};
	},
	stage_ontologies: async (inputs) => {
		const { stageOntologies } = await import('./ontology_install.ts');
		const request = inputs.ontologyRequest;
		if (request === undefined) {
			// lazy:cold this table loads before the configuration does; only the running step needs it
			const { refuseInstall } = await import('./refuse.ts');
			return refuseInstall(
				'install.invalid_input',
				'the ontology choice did not resolve to an install request',
			);
		}
		return { ...(await stageOntologies(request)) };
	},
	install_db_from_default_file: async (inputs) => {
		const { installDbFromSeed, installDbFromSeedForInstall } = await import('./db_restore.ts');
		return {
			...(inputs.installId === undefined
				? await installDbFromSeed()
				: await installDbFromSeedForInstall(inputs.installId)),
		};
	},
	install_ontologies: async (inputs) => {
		const { installOntologies } = await import('./ontology_install.ts');
		return {
			...(await installOntologies({
				userId: inputs.actorUserId,
				pendingThesauri: inputs.hierarchies ?? [],
			})),
		};
	},
	set_root_pw: async (inputs) => {
		const { setRootPassword } = await import('./root_pw.ts');
		return { ...(await setRootPassword(inputs.rootPassword ?? '')) };
	},
	install_hierarchies: async (inputs) => {
		const { installHierarchies } = await import('./hierarchy_import.ts');
		return {
			...(await installHierarchies([...(inputs.hierarchies ?? [])], undefined, inputs.actorUserId)),
		};
	},
	restore_project_database: async (inputs) => {
		// lazy:cold this table loads before the configuration does; only the running step needs it
		const { restoreProjectDatabase } = await import('./project_database.ts');
		const path = String(inputs.posted.project_backup ?? '');
		return { ...(await restoreProjectDatabase(path, inputs.installId ?? '')) };
	},
	backup_project_database: async (inputs) => {
		// lazy:cold this table loads before the configuration does; only the running step needs it
		const { backupProjectDatabase } = await import('./project_database.ts');
		return { ...(await backupProjectDatabase(inputs.projectBackup ?? '', inputs.installId ?? '')) };
	},
	migrate_tool_config: async (inputs) => {
		// lazy:cold this table loads before the configuration does; only the running step needs it
		const { carryToolSettings } = await import('./project_steps.ts');
		if (inputs.projectConfig === undefined) {
			// lazy:cold this table loads before the configuration does; only the running step needs it
			const { refuseInstall } = await import('./refuse.ts');
			return refuseInstall('install.invalid_input', 'the v6 configuration was not read');
		}
		return { ...(await carryToolSettings(inputs.projectConfig.toolMoves)) };
	},
	migrate_passwords: async (inputs) => {
		// lazy:cold this table loads before the configuration does; only the running step needs it
		const { convertProjectPasswords } = await import('./project_steps.ts');
		const rootReset = inputs.posted.reset_root_password === true;
		return { ...(await convertProjectPasswords(inputs.legacyKey ?? null, rootReset)) };
	},
	reset_root_pw: async (inputs) => {
		// lazy:cold this table loads before the configuration does; only the running step needs it
		const { resetProjectRoot } = await import('./project_steps.ts');
		return { ...(await resetProjectRoot(inputs.rootPassword ?? '')) };
	},
	check_root_login: async (inputs) => {
		// lazy:cold this table loads before the configuration does; only the running step needs it
		const { checkProjectRoot } = await import('./project_steps.ts');
		return { ...(await checkProjectRoot(inputs.rootPassword ?? '')) };
	},
	register_tools: async () => {
		const { registerInstallTools } = await import('./register_tools.ts');
		return { ...(await registerInstallTools()) };
	},
	install_finish: async () => {
		const { installFinish } = await import('./finish.ts');
		return { ...(await installFinish()) };
	},
	verify_dev_server: async (inputs) => {
		const { verifyDevServe } = await import('./dev_serve.ts');
		const result = await verifyDevServe({ rootPassword: inputs.rootPassword ?? '' });
		if (!result.served) {
			// lazy:cold this table loads before the configuration does; only the running step needs it
			const { refuseInstall } = await import('./refuse.ts');
			// The cause, named; the install is sealed by now, so --resume runs the check again
			// (its remedies name the written .env: the sealed plan's answers are fixed).
			// Root in a user's tree is the same conflict install_dev_dependencies refuses.
			const code = result.cause === 'owner' ? 'install.state_conflict' : 'install.step_failed';
			return refuseInstall(code, `${result.message} — then --resume`);
		}
		return { ok: true, msg: result.message, url: result.url, warnings: result.warnings };
	},
});
