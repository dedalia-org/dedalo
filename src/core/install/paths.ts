/**
 * Filesystem anchors for the install subsystem — all derived from the repo root
 * so they resolve identically under the server, the CLI, and tests regardless of
 * cwd. The seed dump and hierarchy import files are VENDORED under install/.
 */

import { join } from 'node:path';
import { privateDir, projectRoot, readEnv } from '../../config/env.ts';
import { DEDALO_VERSION_MAJOR_MINOR } from '../update/version.ts';

/**
 * The private config directory the installer WRITES to (.env, state, sessions,
 * backups). Defaults to the real <repo>/../private, but honors the test-only
 * override DEDALO_INSTALL_PRIVATE_DIR so a gate can point config_persist /
 * check_directories at a scratch dir and never touch the live ../private/.env.
 */
export function installPrivateDir(): string {
	return readEnv('DEDALO_INSTALL_PRIVATE_DIR') ?? privateDir;
}

/** The vendored core seed dump restored into an empty DB (PHP dedalo7_install). */
export const SEED_DUMP_PATH: string = join(projectRoot, 'install/db/dedalo_install.pgsql.gz');

/**
 * The seed's provenance manifest (install/seed_build.ts writes it with the seed;
 * install_seed_manifest_tripwire holds the two together and to their sources).
 */
export const SEED_MANIFEST_PATH: string = join(
	projectRoot,
	'install/db/dedalo_install.manifest.json',
);

/** The repo-owned seed sources that are not ontology packages (schema, langs, registry). */
export const SEED_SOURCES_DIR: string = join(projectRoot, 'install/db/seed');

/**
 * The vendored ontology dir of this engine's major.minor. The INSTALLER reads
 * exactly one domain file from it (`oh.copy.gz`, + the `oh` entry of its
 * `ontology.json` — ontology_choice.ts); everything else there serves the
 * ontology-server role (IS_AN_ONTOLOGY_SERVER).
 */
export const VENDORED_ONTOLOGY_DIR: string = join(
	projectRoot,
	'install/import/ontology',
	DEDALO_VERSION_MAJOR_MINOR,
);

/**
 * Where the install's ontology files are staged (fetched + verified) before
 * the database is touched — under the private dir, removed after a successful
 * import (ontology_install.ts).
 */
export function installOntologyStagingDir(): string {
	return join(installPrivateDir(), 'install', 'ontology_staging');
}

/**
 * Where the developer route keeps its development listener's certificate
 * material (DEV_ROUTE_SERVE §1.2): `<private>/tls` — outside the checkout, so
 * never in a release zip or an image; issued by the ONE local-CA generator
 * (deploy/dedalo-tls-rotate.sh `--dir`), owned by the developer (never root).
 */
export function devTlsDir(): string {
	return join(installPrivateDir(), 'tls');
}

/** Directory holding the vendored hierarchy import files + metadata JSONs. */
export const HIERARCHY_IMPORT_DIR: string = join(projectRoot, 'install/import/hierarchy');

/**
 * The generated key census the installer drops next to the operator's `.env`.
 *
 * GENERATED from `src/config/catalog/` (`bun run config:gen`) and gated byte-for-byte by
 * `config_docs_tripwire` — so the copy an administrator finds in ../private/ can never
 * describe a key this engine does not read. It is a shipped artifact, exactly like
 * SEED_DUMP_PATH above; it is NOT rendered at install time (a render bug must not be able
 * to touch an install).
 */
export const SAMPLE_ENV_PATH: string = join(projectRoot, 'install/sample.env');

/** The script a superuser runs to hand an existing project's database to its role (existing_target.ts). */
export const PROJECT_OWNERSHIP_SQL_PATH: string = join(
	projectRoot,
	'install/db/project_ownership.sql',
);
