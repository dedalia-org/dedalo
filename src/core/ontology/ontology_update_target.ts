/**
 * Two pure-ish halves of the UPDATE_PROCESS Phase 2 orchestrator
 * (`ontology_update.ts` updateOntology), extracted so they are reachable
 * WITHOUT the ONTOLOGY_SERVERS / IS_AN_ONTOLOGY_SERVER config the live
 * orchestrator returns on:
 *
 *   1. resolveUpdateTarget  — WC-023 D5: the network target is re-resolved
 *      from the CONFIG catalog by origin; the client-supplied `server.url`
 *      only selects a configured entry — an unlisted origin is refused.
 *   2. stageOntologyFiles   — Phase A: download (or copy, for a local master)
 *      every manifest file into the staging dir, gunzip under caps, sanity
 *      check the COPY payload, and build the StagedFile list. Wholly
 *      non-destructive and fully abortable — nothing here touches the DB.
 *
 * `stageOntologyFiles` RECOMPUTES each file's `section_tipo` from its tld
 * (`es` → `es0`, `matrix_dd` → `matrix_dd`): the options schema still accepts
 * a client `section_tipo`, so honouring it would let an `es` package aim its
 * scoped DELETE at `dd0`. The recompute is the guard.
 */

import { cpSync, statSync } from 'node:fs';
import { MATRIX_COPY_COLUMNS } from '../db/matrix_write.ts';
import type { ReportEntry } from '../errors/report_issue.ts';
import {
	confinedPath,
	copySanityCheck,
	digestRefusal,
	downloadRemoteOntologyFile,
	gunzipWithCaps,
} from './data_io_import.ts';
import { normalizeOntologyDependencies, type OntologyDependency } from './ontology_dependencies.ts';
import { reportOntologyProgress } from './update_progress.ts';

/** One manifest entry as the client sends it (updateOntologyOptionsSchema shape). */
export interface OntologyUpdateFile {
	tld: string;
	/** Accepted by the schema but IGNORED — recomputed from `tld`. */
	section_tipo?: string | undefined;
	url: string;
	typology_id?: number | string | null | undefined;
	name_data?: unknown;
	/**
	 * The manifest's declared dependencies (`info.active_ontologies[i].dependencies`),
	 * forwarded as the source declared them (`{tld, main, mandatory}` objects);
	 * absent = NOT declared. Normalized by the stager (ontology_dependencies.ts
	 * normalizeOntologyDependencies — WC-2026-10-10-ontology-dependencies-hierarchy60).
	 */
	dependencies?: unknown;
	/**
	 * The master manifest's sha256 of this file (`info.files_sha256`, U-41) —
	 * set ONLY by resolveOntologySource from the manifest, never by the client;
	 * the stager refuses bytes that do not hash to it. Absent = unverified.
	 */
	sha256?: string | undefined;
}

export interface StagedFile {
	tld: string;
	/** RECOMPUTED from the tld — never the client's value. */
	sectionTipo: string;
	/** Decompressed, sanity-checked `.copy` payload ready for \copy. */
	stagedPath: string;
	typologyId?: number | string | null;
	nameData?: unknown;
	/**
	 * Declared dependencies (normalized); null = not declared — the import leaves
	 * the registry row's hierarchy60 as it is.
	 */
	dependencies?: OntologyDependency[] | null;
}

/** The config catalog slice resolveUpdateTarget adjudicates against. */
export interface OntologyUpdateCatalog {
	readonly servers: readonly {
		readonly code: string;
		readonly url: string;
		/** The shared TLDs taken from this master (D-8); absent = undeclared. */
		readonly tlds?: readonly string[];
	}[];
	readonly isOntologyServer: boolean;
}

/**
 * A CODE-ONLY entry: on an ontology SERVER, an ONTOLOGY_SERVERS entry without
 * `tlds` (absent or empty) only SUPPLIES an accepted access code. It is not a
 * provider: nothing is pulled from it and it is never offered as a pull target.
 */
export function isCodeOnlyEntry(entry: { readonly tlds?: readonly string[] }): boolean {
	return entry.tlds === undefined || entry.tlds.length === 0;
}

/**
 * The entries this install may PULL from. An ordinary install: all of them.
 * An ontology server: only the providers (entries WITH tlds) — code-only
 * entries are access codes, not sources.
 */
export function pullServers<Entry extends { readonly tlds?: readonly string[] }>(catalog: {
	readonly servers: readonly Entry[];
	readonly isOntologyServer: boolean;
}): readonly Entry[] {
	return catalog.isOntologyServer
		? catalog.servers.filter((entry) => !isCodeOnlyEntry(entry))
		: catalog.servers;
}

/**
 * The TLDs the Update ontology panel opens with ticked: the tracked set and the shared value
 * lists. On an ontology server with a provider, only those a provider lists — what the
 * unattended run takes: the server writes the others itself, and a tick replaces them. They
 * stay tickable. Owner ruling 2026-12-24 (RDA-1090).
 */
export function panelDefaultTlds(
	catalog: Pick<OntologyUpdateCatalog, 'servers' | 'isOntologyServer'>,
	tracked: readonly string[],
): { tlds: string[]; fromProviders: boolean } {
	const selection = [...new Set([...tracked, 'matrix_dd'])];
	const listed = catalog.isOntologyServer
		? new Set(pullServers(catalog).flatMap((entry) => entry.tlds ?? []))
		: new Set<string>();
	if (listed.size === 0) return { tlds: selection, fromProviders: false };
	return { tlds: selection.filter((tld) => listed.has(tld)), fromProviders: true };
}

export interface UpdateTarget {
	isLocal: boolean;
	/** The download pin: every file must come from this origin. */
	configuredOrigin: string | null;
	/**
	 * The configured entry's exact URL — WHICH master, when several share one
	 * origin (`/dedalo/…` beside `/dedalo_test/…`). Absent = by origin (installer).
	 */
	configuredUrl?: string;
}

/**
 * Match the selected server against the configured catalog by its EXACT URL
 * (normalized), or accept the `localhost` pseudo-server when this instance is
 * itself an ontology master. Returns the resolved target, or the refusal
 * (`error` + the operator-facing `msg`).
 *
 * Never by code: masters routinely share one access code. Never by origin
 * alone: two masters may share a host under different paths (a test master
 * beside the real one), and the origin match handed the FIRST to a panel that
 * had picked the second. The selected url only SELECTS among configured
 * entries; the returned url and origin are the catalog's, so an unlisted host
 * is refused, never reached (D5).
 */
export function resolveUpdateTarget(
	server: { name: string; url: string; code: string },
	catalog: OntologyUpdateCatalog,
): UpdateTarget | { error: string; msg: string } {
	if (server.code === 'localhost' && catalog.isOntologyServer) {
		return { isLocal: true, configuredOrigin: null };
	}
	// by exact url (which master, when several share one origin), among the
	// entries this install may PULL from (an ontology server's code-only
	// entries are access codes, not sources)
	const configured = findConfiguredServer(pullServers(catalog), server.url);
	if (configured === undefined) {
		return {
			error: `unknown ontology server: ${originOf(server.url) ?? server.url}`,
			msg: 'Error. The selected server is not configured on this instance',
		};
	}
	return {
		isLocal: false,
		configuredOrigin: originOf(configured.url),
		configuredUrl: configured.url,
	};
}

/** The configured entry whose url is `url` (normalized); undefined = not configured. */
export function findConfiguredServer<Entry extends { readonly url: string }>(
	servers: readonly Entry[],
	url: string,
): Entry | undefined {
	const wanted = hrefOf(url);
	return wanted === null ? undefined : servers.find((entry) => hrefOf(entry.url) === wanted);
}

function hrefOf(url: string): string | null {
	try {
		return new URL(url).href;
	} catch {
		return null;
	}
}

function originOf(url: string): string | null {
	try {
		return new URL(url).origin;
	} catch {
		return null;
	}
}

/**
 * Phase A — stage EVERY manifest file (non-destructive, fully abortable).
 * The caller owns the staging dir lifecycle (create before, remove after).
 * Failure returns `{errors, msg?}`; a missing `msg` means the caller keeps its
 * current message (PHP/TS parity with the inline original).
 */
export async function stageOntologyFiles(
	files: readonly OntologyUpdateFile[],
	target: UpdateTarget,
	dirs: { ioPath: string; stagingDir: string },
): Promise<{ staged: StagedFile[]; messages: string[] } | { errors: ReportEntry[]; msg?: string }> {
	const { isLocal, configuredOrigin } = target;
	const { ioPath, stagingDir } = dirs;
	const messages: string[] = [];
	const staged: StagedFile[] = [];
	const seenTlds = new Set<string>();
	for (const [index, file] of files.entries()) {
		reportOntologyProgress('download', index, files.length, file.tld);
		if (seenTlds.has(file.tld)) {
			return { errors: [`duplicate tld in file list: ${file.tld}`] };
		}
		seenTlds.add(file.tld);
		const expectedBasename = `${file.tld}.copy.gz`;
		const gzPath = confinedPath(stagingDir, expectedBasename);
		if (gzPath === null) {
			return { errors: [`unconfined staging name: ${expectedBasename}`] };
		}
		if (isLocal) {
			const failure = await stageLocalFile(file, ioPath, gzPath);
			if (failure !== null) return failure;
		} else {
			const downloaded = await downloadRemoteOntologyFile({
				url: file.url,
				configuredOrigin: configuredOrigin as string,
				expectedBasename,
				targetDir: stagingDir,
				expectedSha256: file.sha256,
			});
			messages.push(downloaded.msg);
			if (downloaded.ok !== true) {
				return {
					errors: [...downloaded.errors],
					msg: `Error. Download failed for ${expectedBasename}`,
				};
			}
		}
		const stagedPath = gzPath.slice(0, -'.gz'.length);
		await gunzipWithCaps(gzPath, stagedPath);
		const sanity = copySanityCheck(stagedPath, MATRIX_COPY_COLUMNS.length);
		if (sanity !== null) {
			return {
				errors: [`${expectedBasename}: ${sanity}`],
				msg: `Error. Staged file failed validation: ${expectedBasename}`,
			};
		}
		staged.push({
			tld: file.tld,
			sectionTipo: file.tld === 'matrix_dd' ? 'matrix_dd' : `${file.tld}0`,
			stagedPath,
			typologyId: file.typology_id ?? null,
			nameData: file.name_data ?? null,
			dependencies: stagedDependencies(file, messages),
		});
	}
	return { staged, messages };
}

/**
 * Local-package source: the file already sits in the IO dir — copied by name,
 * no self-HTTP round trip (wire-invisible shortcut) — and, when the manifest
 * names its sha256, verified like a download (U-41). Null = staged.
 */
async function stageLocalFile(
	file: OntologyUpdateFile,
	ioPath: string,
	gzPath: string,
): Promise<{ errors: ReportEntry[]; msg: string } | null> {
	const expectedBasename = `${file.tld}.copy.gz`;
	const source = confinedPath(ioPath, expectedBasename);
	if (source === null || !statSafe(source)) {
		return {
			errors: [`local ontology file missing: ${expectedBasename}`],
			msg: `Error. Local ontology file missing: ${expectedBasename}`,
		};
	}
	cpSync(source, gzPath);
	const mismatch = await digestRefusal(gzPath, file.sha256);
	return mismatch === null ? null : { errors: [mismatch.error], msg: mismatch.msg };
}

/** A file's declared dependencies, normalized (notes into `messages`); matrix_dd declares none. */
function stagedDependencies(
	file: OntologyUpdateFile,
	messages: string[],
): OntologyDependency[] | null {
	if (file.tld === 'matrix_dd') return null;
	return normalizeOntologyDependencies(file.tld, file.dependencies, messages);
}

function statSafe(path: string): boolean {
	try {
		return statSync(path).size >= 0;
	} catch {
		return false;
	}
}
