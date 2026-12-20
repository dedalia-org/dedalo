/**
 * The install seed's PROVENANCE MANIFEST — install/db/dedalo_install.manifest.json,
 * written by the seed compiler (seed_build.ts) next to the seed it produced.
 *
 * It answers, for a committed seed, the three questions a binary blob cannot:
 *  - is this the file the compiler wrote? (`seed.sha256`)
 *  - was it compiled from the DATA in this checkout? (`sources`: one sha256 per
 *    data file the compiler reads — its declared inputs in seed_sources.ts
 *    (schema, migrations, ontology release, langs, registry, scaffold) and every
 *    DATA module its import closure imports (db_pg_definitions.json, the update
 *    catalog…), DERIVED by `compilerClosure`, never a hand list — plus
 *    `engine_version` and `rules_digest`). The hermetic tripwire reds on any drift.
 *  - what CODE was it last proven against? (`code_closure`: the digest and file
 *    list of the compiler's import closure — ~600 engine files). DIAGNOSTICS ONLY
 *    (P2-18 ruling B, 2026-12-20): a seed is stale when REBUILDING it gives other
 *    bytes, not when a file of the closure changed. The authority for code drift
 *    is seed_build_native's REPRODUCIBLE leg (`reproducibleFindings`): every DB-tier
 *    run compiles HEAD and compares its content to the committed seed.
 *  - what does it contain? (`tables`: COPY rows per table; `seed.content_sha256`:
 *    the dump with pg_dump's per-run noise removed — equal across machines)
 * and records what proved it (`verified`: the fresh-install checks).
 *
 * Pure + file reads only (no database): install_seed_manifest_tripwire runs it
 * hermetically against the committed artefact.
 */

import { createHash } from 'node:crypto';
import { existsSync, readdirSync, statSync } from 'node:fs';
import { readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join, relative } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { projectRoot } from '../../config/env.ts';
import { DedaloError } from '../errors/index.ts';
import { DEDALO_DATA_VERSION, formatVersion } from '../update/version.ts';
import {
	ONTOLOGY_RELEASE_DIR,
	SEED_LANGS_PATH,
	SEED_MIGRATIONS_DIR,
	SEED_ONTOLOGY_TLDS,
	SEED_RECORDS,
	SEED_REGISTRY_PATH,
	SEED_SCAFFOLD_PATH,
	SEED_SCHEMA_PATH,
	SEED_SHIPPED_TABLES,
} from './seed_sources.ts';

export const SEED_MANIFEST_FORMAT = 2;

export interface SeedManifest {
	format: number;
	engine_version: string;
	seed: {
		file: string;
		bytes: number;
		sha256: string;
		content_sha256: string;
		/** The pg_dump that wrote it: its header lines are part of the content. */
		pg_dump_version: string;
	};
	/** repo-relative path → sha256, every DATA file the seed was compiled from. */
	sources: Record<string, string>;
	/**
	 * The compiler's code closure at the compile — diagnostics only ("changed since the
	 * last proven build"); never a hermetic finding. See the header.
	 */
	code_closure: { digest: string; files: string[] };
	/** sha256 of the compiler's declared rules (records, TLD lists, shipped tables). */
	rules_digest: string;
	/** The ontology release the seed ships (ontology.json). */
	ontology_release: { version: string; date: string };
	/** COPY rows per table in the dump (tables with zero rows included). */
	tables: Record<string, number>;
	/** The fresh-install verification that proved this seed. */
	verified: { checks: string[] };
}

export function sha256Hex(bytes: Uint8Array | string): string {
	return createHash('sha256').update(bytes).digest('hex');
}

export async function sha256File(path: string): Promise<string> {
	return sha256Hex(await readFile(path));
}

/** Where the compiler starts: the parent (seed_build.ts) and the compile child it spawns. */
export const SEED_COMPILER_ENTRIES: readonly string[] = Object.freeze([
	'src/core/install/seed_build.ts',
	'scripts/seed_build_child.ts',
]);

const CODE_MODULE = /\.(?:[cm]?ts|[cm]?js|tsx|jsx)$/;
/** A relative import specifier (`./x`, `../x`) — a bare one names a package, outside the repo's sources. */
const RELATIVE_SPECIFIER = /^\.\.?\//;

/** The closure walk could not complete: the operator's sentence, under the seed compiler's registered code. */
function closureFailed(sentence: string): never {
	throw new DedaloError('maintenance.action_failed', {
		message: sentence,
		publicMessage: `Error. ${sentence}`,
	});
}

/**
 * The compiler's IMPORT CLOSURE from `entries` (repo-relative), walked through every
 * relative value import — static, dynamic (a literal specifier) and require — as Bun's
 * transpiler scans them (type-only imports carry no code and are not walked). `code`:
 * the TS/JS modules reached; `data`: every other module imported — JSON, SQL… — the
 * data the compiler loads through `import`. Repo-relative, sorted. HONEST LIMIT: a
 * dynamic import with a computed specifier is not followed; a read through a path
 * (`readFile`) is a declared input of seed_sources.ts or it is the DB tier's to see.
 */
export async function compilerClosure(
	entries: readonly string[] = SEED_COMPILER_ENTRIES,
	root: string = projectRoot,
): Promise<{ code: string[]; data: string[] }> {
	const transpiler = new Bun.Transpiler({ loader: 'ts' });
	const seen = new Set<string>();
	const pending = entries.map((entry) => resolveModule(join(root, entry), root));
	while (pending.length > 0) {
		const file = pending.pop() as string;
		if (seen.has(file)) continue;
		requireModule(file, root);
		seen.add(file);
		pending.push(...(await relativeImports(transpiler, file, root)));
	}
	const all = [...seen].map((file) => relative(root, file)).sort();
	return {
		code: all.filter((file) => CODE_MODULE.test(file)),
		data: all.filter((file) => !CODE_MODULE.test(file)),
	};
}

/** A module of the closure must exist (a resolved import that vanished is a refusal). */
function requireModule(file: string, root: string): void {
	if (!existsSync(file))
		closureFailed(`${relative(root, file)} does not exist (the seed compiler's import closure).`);
}

/**
 * The modules a CODE module imports through a relative specifier, resolved; none for a
 * data module (JSON, SQL…: it imports nothing).
 */
async function relativeImports(
	transpiler: Bun.Transpiler,
	file: string,
	root: string,
): Promise<string[]> {
	if (!CODE_MODULE.test(file)) return [];
	// Async: the seed build is reachable from the maintenance dispatch, and a sync read of
	// ~600 modules would stall the one event loop (sync_io_on_request_path_tripwire).
	return transpiler
		.scanImports(await readFile(file, 'utf8'))
		.filter(({ path }) => RELATIVE_SPECIFIER.test(path))
		.map(({ path }) => resolveModule(join(dirname(file), path), root));
}

/** A specifier as Bun resolves it: the file itself, an extension, or a directory index. */
function resolveModule(base: string, root: string): string {
	for (const candidate of [
		base,
		`${base}.ts`,
		`${base}.tsx`,
		`${base}.js`,
		join(base, 'index.ts'),
		join(base, 'index.js'),
	])
		if (existsSync(candidate) && !statSync(candidate).isDirectory()) return candidate;
	closureFailed(
		`the import ${relative(root, base)} resolves to no file (the seed compiler's import closure).`,
	);
}

/**
 * Every DATA file the seed is compiled from, repo-relative and sorted: the declared
 * inputs and the closure's data modules. A file added here (a new migration) or
 * changed makes the committed seed STALE — hermetically.
 */
export async function seedSourceFiles(): Promise<string[]> {
	const absolute = [
		SEED_SCHEMA_PATH,
		SEED_SCAFFOLD_PATH,
		SEED_LANGS_PATH,
		SEED_REGISTRY_PATH,
		join(ONTOLOGY_RELEASE_DIR, 'ontology.json'),
		join(ONTOLOGY_RELEASE_DIR, 'matrix_dd.copy.gz'),
		...SEED_ONTOLOGY_TLDS.map((tld) => join(ONTOLOGY_RELEASE_DIR, `${tld}.copy.gz`)),
		...readdirSync(SEED_MIGRATIONS_DIR)
			.filter((name) => /^\d{4}_[a-z0-9_]+\.sql$/.test(name))
			.map((name) => join(SEED_MIGRATIONS_DIR, name)),
	];
	return [
		...new Set([
			...absolute.map((path) => relative(projectRoot, path)),
			...(await compilerClosure()).data,
		]),
	].sort();
}

/** The compiler's code closure: its files and one digest over (path, sha256) of each. */
export async function seedCodeClosure(): Promise<{ digest: string; files: string[] }> {
	const files = (await compilerClosure()).code;
	const lines: string[] = [];
	for (const file of files) lines.push(`${file}\0${await sha256File(join(projectRoot, file))}`);
	return { digest: sha256Hex(lines.join('\n')), files };
}

/**
 * sha256 per source file (a missing file is reported as such, not thrown). `releaseDir`:
 * the release files are READ from there, still KEYED by their shipped path.
 */
export async function seedSourceDigests(
	releaseDir: string = ONTOLOGY_RELEASE_DIR,
): Promise<Record<string, string>> {
	const shipped = `${relative(projectRoot, ONTOLOGY_RELEASE_DIR)}/`;
	const digests: Record<string, string> = {};
	for (const file of await seedSourceFiles()) {
		const path = file.startsWith(shipped)
			? join(releaseDir, file.slice(shipped.length))
			: join(projectRoot, file);
		digests[file] = existsSync(path) ? await sha256File(path) : 'MISSING';
	}
	return digests;
}

/** The compiler's declared rules, as one digest. */
export function seedRulesDigest(): string {
	return sha256Hex(
		JSON.stringify({
			records: SEED_RECORDS,
			ontology_tlds: SEED_ONTOLOGY_TLDS,
			shipped: SEED_SHIPPED_TABLES,
		}),
	);
}

/**
 * pg_dump's per-run noise: the random `\restrict` key (PG ≥ 17.6) and the
 * dated header/footer comments. Everything else is the seed's content.
 */
const DUMP_NOISE =
	/^(?:\\restrict .*|\\unrestrict .*|-- Dumped from database version .*|-- Dumped by pg_dump version .*|-- Started on .*|-- Completed on .*)$/;

/** sha256 of the dump text without pg_dump's per-run noise. */
export function seedContentDigest(dumpText: string): string {
	const lines = dumpText.split('\n').filter((line) => !DUMP_NOISE.test(line));
	return sha256Hex(lines.join('\n'));
}

/** COPY rows per table in a plain dump. */
export function copyRowCounts(dumpText: string): Record<string, number> {
	const counts: Record<string, number> = {};
	let table: string | null = null;
	for (const line of dumpText.split('\n')) {
		if (table === null) {
			const header = /^COPY public\.([a-z_0-9]+) \(/.exec(line);
			if (header !== null) {
				table = header[1] as string;
				counts[table] = 0;
			}
		} else if (line === '\\.') {
			table = null;
		} else {
			counts[table] = (counts[table] ?? 0) + 1;
		}
	}
	return Object.fromEntries(Object.entries(counts).sort(([a], [b]) => a.localeCompare(b)));
}

/** The plain-text dump inside a gzipped seed. */
export async function readSeedDump(seedPath: string): Promise<string> {
	return gunzipSync(await readFile(seedPath)).toString('utf8');
}

/** Build the manifest of a freshly compiled seed. */
export async function buildSeedManifest(input: {
	/** The file to fingerprint (the compiler's `.part`). */
	seedPath: string;
	/** Where it lands (recorded repo-relative). */
	seedFile: string;
	ontologyRelease: { version: string; date: string };
	verifiedChecks: string[];
	/** The release the seed was compiled from (default: the shipped one). */
	releaseDir?: string;
}): Promise<SeedManifest> {
	const dump = await readSeedDump(input.seedPath);
	const bytes = await readFile(input.seedPath);
	return {
		format: SEED_MANIFEST_FORMAT,
		engine_version: formatVersion(DEDALO_DATA_VERSION),
		seed: {
			file: relative(projectRoot, input.seedFile),
			bytes: bytes.length,
			sha256: sha256Hex(bytes),
			content_sha256: seedContentDigest(dump),
			pg_dump_version: /^-- Dumped by pg_dump version (.*)$/m.exec(dump)?.[1] ?? 'unknown',
		},
		sources: await seedSourceDigests(input.releaseDir),
		code_closure: await seedCodeClosure(),
		rules_digest: seedRulesDigest(),
		ontology_release: input.ontologyRelease,
		tables: copyRowCounts(dump),
		verified: { checks: input.verifiedChecks },
	};
}

/** Write the manifest atomically (`.part` → rename). */
export async function writeSeedManifest(manifest: SeedManifest, path: string): Promise<void> {
	const part = `${path}.part`;
	await writeFile(part, `${JSON.stringify(manifest, null, '\t')}\n`);
	await rename(part, path);
}

/** What the tripwire compares a manifest against: the committed seed + this checkout. */
export interface SeedObservation {
	seedSha256: string;
	contentSha256: string;
	tables: Record<string, number>;
	sources: Record<string, string>;
	rulesDigest: string;
	engineVersion: string;
}

export async function observeCommittedSeed(seedPath: string): Promise<SeedObservation> {
	const dump = await readSeedDump(seedPath);
	return {
		seedSha256: await sha256File(seedPath),
		contentSha256: seedContentDigest(dump),
		tables: copyRowCounts(dump),
		sources: await seedSourceDigests(),
		rulesDigest: seedRulesDigest(),
		engineVersion: formatVersion(DEDALO_DATA_VERSION),
	};
}

/**
 * Every way the manifest disagrees with the observation, one line each. Pure:
 * the tripwire plants a mutated manifest / observation to prove each line fires.
 */
export function manifestFindings(manifest: SeedManifest, observed: SeedObservation): string[] {
	return [
		...artefactFindings(manifest, observed),
		...sourceFindings(manifest.sources, observed.sources),
		...versionFindings(manifest, observed),
	];
}

/** The seed file itself: the one written, with the content and rows recorded. */
function artefactFindings(manifest: SeedManifest, observed: SeedObservation): string[] {
	const findings: string[] = [];
	if (manifest.format !== SEED_MANIFEST_FORMAT) findings.push(`manifest format ${manifest.format}`);
	if (manifest.seed.sha256 !== observed.seedSha256) {
		findings.push('the seed file is not the one the compiler wrote (sha256 differs)');
	}
	if (manifest.seed.content_sha256 !== observed.contentSha256) {
		findings.push('the seed content differs from the manifest (content_sha256)');
	}
	if (JSON.stringify(manifest.tables) !== JSON.stringify(observed.tables)) {
		findings.push('the seed row counts differ from the manifest');
	}
	return findings;
}

/** Every source: present in both, with the same digest — else the seed is STALE. */
function sourceFindings(
	declared: Record<string, string>,
	current: Record<string, string>,
): string[] {
	const findings: string[] = [];
	for (const file of Object.keys(current).filter((name) => !(name in declared))) {
		findings.push(`STALE: source ${file} is newer than the seed (not in the manifest)`);
	}
	for (const file of Object.keys(declared).filter((name) => !(name in current))) {
		findings.push(`STALE: source ${file} is gone`);
	}
	for (const file of Object.keys(current).filter((name) => name in declared)) {
		if (declared[file] !== current[file]) {
			findings.push(`STALE: source ${file} changed since the seed was compiled`);
		}
	}
	return findings.sort();
}

/** The compiler's rules and the engine version the seed was compiled for. */
function versionFindings(manifest: SeedManifest, observed: SeedObservation): string[] {
	const findings: string[] = [];
	if (manifest.rules_digest !== observed.rulesDigest) {
		findings.push('STALE: the compiler rules changed since the seed was compiled');
	}
	if (manifest.engine_version !== observed.engineVersion) {
		findings.push(
			`STALE: compiled for ${manifest.engine_version}, engine is ${observed.engineVersion}`,
		);
	}
	return findings;
}

/**
 * THE AUTHORITY FOR CODE DRIFT (P2-18 ruling B): `built` is what HEAD compiles to (a
 * fresh compile, seed_build_native on every DB-tier run), `committed` the vendored
 * manifest. The seed is stale exactly when the CONTENT differs — content digest or
 * row counts — whatever the code closure says; a closure that changed while the
 * content did not is green (the edit did not touch the seed). Each finding names the
 * fix and, as a diagnostic, how the code closure moved since the last proven build.
 */
export function reproducibleFindings(built: SeedManifest, committed: SeedManifest): string[] {
	const findings: string[] = [];
	if (built.seed.content_sha256 !== committed.seed.content_sha256)
		findings.push(
			`STALE: the committed seed is not what HEAD compiles to (content ${committed.seed.content_sha256.slice(0, 12)} committed, ${built.seed.content_sha256.slice(0, 12)} compiled)`,
		);
	if (JSON.stringify(built.tables) !== JSON.stringify(committed.tables))
		findings.push('STALE: the committed seed row counts are not what HEAD compiles to');
	if (findings.length === 0) return [];
	const fix =
		'run `bun run seed:build` and commit install/db/dedalo_install.pgsql.gz + its manifest together';
	return findings.map((line) => `${line} — ${fix}. ${codeClosureDiagnostic(built, committed)}`);
}

/** How the code closure moved between two manifests — words for a finding, never a verdict. */
export function codeClosureDiagnostic(now: SeedManifest, then: SeedManifest): string {
	const before = then.code_closure;
	if (before === undefined) return 'The committed manifest records no code closure (format 1).';
	if (before.digest === now.code_closure.digest)
		return 'The code closure is unchanged since the last proven build: a data input or the toolchain (pg_dump) moved.';
	const previous = new Set(before.files);
	const current = new Set(now.code_closure.files);
	const added = now.code_closure.files.filter((file) => !previous.has(file));
	const removed = before.files.filter((file) => !current.has(file));
	return `The code closure changed since the last proven build (${now.code_closure.files.length} files; added: ${added.join(', ') || 'none'}; removed: ${removed.join(', ') || 'none'}; \`git log\` on them names the edit).`;
}
