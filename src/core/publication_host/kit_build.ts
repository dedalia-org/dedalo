/**
 * THE PANEL'S KIT — the publication-host kit (kit.ts, the format `hostagent:pack` writes) built
 * by the engine for a saved draft (drafts.ts), from the INSTALLED release
 * (engineering/PUBLICATION_HOST_SPEC.md §9.14; engineering/OUTBOUND_SPEC.md §5).
 *
 * SOURCE = WHAT THE UPDATER VERIFIED. The kit's source is the agent package and the two Bun pin
 * files, censused at extract time in the publication manifest (update/publication_manifest.ts,
 * the kit census): every build re-proves the tree against it (verifyKitSourceTree) and re-hashes
 * every file it reads against the same manifest (the TOCTOU half). A dev checkout (no verified
 * release) or a manifest without the kit census is refused, naming `bun run hostagent:pack` —
 * the CLI that packs a checkout. The kit never carries what was not verified.
 *
 * NO VERIFIED RELEASE = AN UNRELEASED BUILD (owner decision 2026-11-29, the kit follows the API
 * bundles: WC-2026-11-29-publication-api-unreleased-build, addendum). A process with no install
 * digest over a tree with no install stamp builds the kit from its OWN tree: the census of the
 * kit's source as it stands (the agent package minus test material, the Bun pins, the
 * SOURCE_MANIFEST files) is the build's manifest, its digest (its own domain) names the kit
 * `<version>_<digest7>-unreleased`, every file is still re-hashed against that census when it is
 * read, and the kit carries the mark (kit.ts KIT_UNRELEASED_NAME, listed in its MANIFEST). Only a
 * caller that ALLOWS it builds one (`allowUnreleased`: root's build_kit). A process WITH a digest
 * never takes that road: its refusals are unchanged.
 *
 * DEPENDENCIES — NO NEW DOOR. The agent's production node_modules are installed exactly where and
 * how the work system already installs release dependencies for the Publication API v2 bundles
 * (api_bundles.ts): under the code updater's backup root (`<backup>/.pubapi_build/<release>/`),
 * by the PINNED Bun (`process.execPath`), `install --frozen-lockfile --production --linker
 * hoisted --ignore-scripts`, with the minimal environment and the shared install cache
 * (installV2DepsReal), and walked by the same refusals (dependencyFiles). It is the SAME egress
 * (OUTBOUND_SPEC §5, the package-registry fetch of a release's dependencies), reached from the
 * same panel by a root-only action; no door is added to the engine's request path.
 *
 * THE DRAFT IS JUDGED TWICE. Saved, by the agent's zero-dependency rules in-process (drafts.ts);
 * built, by the agent's own zod parseDraft in a child Bun inside the kit's copy (kit.ts
 * draftJudgeProgram), exactly as the CLI packer does: the code that goes into the kit judges it.
 *
 * CACHE: `<backup>/.pubapi_build/<release>/kits/<name>.tar.gz` + `<name>.json`. The sidecar is
 * written LAST, after the file re-hashed to the writer's sha256; a hit needs the same release,
 * digest and draft bytes AND the file re-hashing. The release dir is pruned with the API bundles'.
 * Builds of one name+release share one promise (kitBuildsInFlight).
 *
 * ASYNC ONLY (sync_io_on_request_path_tripwire): reached from the panel's actions.
 */

import { randomUUID } from 'node:crypto';
import { constants as FS } from 'node:fs';
import {
	chmod,
	mkdir,
	open,
	readdir,
	readFile,
	rename,
	rm,
	stat,
	writeFile,
} from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { draftServesV1 } from '../../../publication/host_agent/src/provision/init/draft.ts';
import { config } from '../../config/config.ts';
import { projectRoot } from '../../config/env.ts';
import { isJsonObject } from '../concepts/guards.ts';
import { resolveCodeBackupRoot } from '../update/code_update.ts';
import { INSTALLED_DIGEST } from '../update/install_stamp.ts';
import {
	censusPublicationTree,
	KIT_PIN_FILES,
	manifestKitFiles,
	PUBLICATION_AGENT_ROOT,
	type PublicationManifest,
	readPublicationManifest,
	verifyKitSourceTree,
} from '../update/publication_manifest.ts';
import { DEDALO_DATA_VERSION, formatVersion } from '../update/version.ts';
import {
	API_BUILD_DIR,
	ApiBundleError,
	assertRegistryLockfile,
	dependencyFiles,
	installV2DepsReal,
	publicationReleaseId,
	readBundleFile,
	v2DepsInstallEnv,
} from './api_bundles.ts';
import { draftFileJson, type MediaFolders, type PanelDraft } from './drafts.ts';
import {
	AGENT_REL,
	buildKit,
	type DraftVerdict,
	draftJudgeProgram,
	draftVerdictFrom,
	excludedFromKit,
	INSTALL_SH_REL,
	KIT_UNRELEASED_NAME,
	type KitConstants,
	type KitFile,
	kitConstants,
	kitFileName,
	PackRefused,
} from './kit.ts';
import { type ReleaseKind, releaseKindOfId, UNRELEASED_RELEASE_ID } from './release_id.ts';
import { engineMediaFolders } from './rules.ts';
import { treeIsStamped, unreleasedDigest, unreleasedReleaseId } from './unreleased_build.ts';

export const KITS_DIR = 'kits';
/** How long the draft judge may run (it parses one small file). */
export const KIT_JUDGE_TIMEOUT_MS = 60_000;
const SHA256_HEX = /^[0-9a-f]{64}$/;
/** Domain separation: a kit's census digest is never the API tree's of the same bytes. */
export const KIT_UNRELEASED_DIGEST_DOMAIN = 'dedalo-publication-host-kit-unreleased-build/1';

export type KitBuildReason =
	| 'no_verified_release'
	| 'unreleased_not_allowed'
	| 'unsafe_seams'
	| 'missing_manifest'
	| 'digest_mismatch'
	| 'drift'
	| 'source_missing'
	| 'not_regular_file'
	| 'deps_install_failed'
	| 'deps_symlink'
	| 'deps_unpinned'
	| 'dev_dependency'
	| 'draft_refused'
	| 'kit_refused'
	| 'write_mismatch';

/** A refused kit build; `paths` names the files (tree keys or kit paths). Never a secret. */
export class KitBuildError extends Error {
	readonly reason: KitBuildReason;
	readonly paths: readonly string[];
	constructor(reason: KitBuildReason, message: string, paths: readonly string[] = []) {
		super(message);
		this.name = 'KitBuildError';
		this.reason = reason;
		this.paths = Object.freeze([...paths]);
	}
}

export interface PanelKit {
	name: string;
	instance: string;
	release: string;
	/** The kind `release` spells: a verified release's kit, or an unreleased build's. */
	kind: ReleaseKind;
	sha256: string;
	size: number;
	built_at: string;
	/** The file name install.sh is told (`--kit <file>`). */
	file_name: string;
	/** Absolute path of the cached kit (server side only: never on the wire). */
	file: string;
}

export interface KitBuildSeams {
	treeRoot?: string;
	backupRoot?: string;
	digest?: string | null;
	version?: string;
	/** The production install into the kit copy (default: installV2DepsReal, the pinned Bun). */
	installDeps?: (agentDir: string) => Promise<void>;
	/** The draft judge (default: the agent's parseDraft in a child Bun). */
	judge?: (agentDir: string, draftPath: string) => Promise<DraftVerdict>;
	/** The work system's entity name (default: config.entity); null = the draft carries none. */
	entity?: string | null;
	/** The work system's media folders (default: rules.ts engineMediaFolders). */
	mediaFolders?: MediaFolders;
}

/** Who is asking: only root's build_kit may build the kit of an UNRELEASED build. */
export interface KitBuildOptions {
	allowUnreleased?: boolean;
}

/** What a kit is built from: the release it is named after and the manifest its files are held to. */
interface KitSource {
	release: string;
	/** The verified archive digest, or the unreleased census digest (the sidecar's identity). */
	digest: string;
	/** Re-proved on every call for a verified release; the census itself for an unreleased build. */
	manifest: () => Promise<PublicationManifest>;
}

interface Context {
	treeRoot: string;
	backupRoot: string;
	digest: string | null;
	version: string;
	installDeps: (agentDir: string) => Promise<void>;
	judge: (agentDir: string, draftPath: string) => Promise<DraftVerdict>;
	/** This work system's entity name: the kit draft's `entity` (drafts.ts draftFileJson). */
	entity: string | null;
	/** Its media folders (drafts.ts draftMedia). */
	mediaFolders: MediaFolders | null;
}

/** The kit's `draft.json` text: the ONE spelling its bytes, its cache key and its sidecar hash read. */
function kitDraftText(ctx: Pick<Context, 'entity' | 'mediaFolders'>, draft: PanelDraft): string {
	return draftFileJson(draft, ctx.entity, ctx.mediaFolders);
}

interface Sidecar {
	version: 1;
	name: string;
	instance: string;
	release: string;
	digest: string;
	draft_sha256: string;
	sha256: string;
	size: number;
	built_at: string;
}

/**
 * Kit builds in flight, keyed backupRoot + release + draft name — never request identity — so a
 * double click shares one install. Deleted the moment the build settles (module_state_tripwire).
 */
const kitBuildsInFlight = new Map<string, Promise<PanelKit>>();

function resolveContext(seams: KitBuildSeams): Context {
	if (seams.treeRoot !== undefined && seams.backupRoot === undefined) {
		throw new KitBuildError(
			'unsafe_seams',
			'kit refused (unsafe_seams): a scratch treeRoot must name its own backupRoot',
		);
	}
	return {
		...releaseSeams(seams),
		...actionSeams(seams),
		entity: seams.entity === undefined ? config.entity : seams.entity,
		mediaFolders: seams.mediaFolders ?? engineMediaFolders(),
	};
}

/** Where the release is and what it is: the seams, or this installation's own. */
function releaseSeams(
	seams: KitBuildSeams,
): Pick<Context, 'treeRoot' | 'backupRoot' | 'digest' | 'version'> {
	return {
		treeRoot: seams.treeRoot ?? projectRoot,
		backupRoot: seams.backupRoot ?? resolveCodeBackupRoot(),
		digest: seams.digest === undefined ? INSTALLED_DIGEST : seams.digest,
		version: seams.version ?? formatVersion(DEDALO_DATA_VERSION),
	};
}

/** The two outside effects a build runs: the seams, or the real installer and judge. */
function actionSeams(seams: KitBuildSeams): Pick<Context, 'installDeps' | 'judge'> {
	return {
		installDeps: seams.installDeps ?? installV2DepsReal,
		judge: seams.judge ?? judgeInChild,
	};
}

function releaseOf(ctx: Context): string {
	try {
		return publicationReleaseId(ctx.version, ctx.digest);
	} catch (error) {
		if (error instanceof ApiBundleError) {
			throw new KitBuildError(
				'no_verified_release',
				'kit refused (no_verified_release): this engine tree has no verified install digest (a dev checkout or a pre-stamp install) — build the kit on the checkout with `bun run hostagent:pack`',
			);
		}
		throw error;
	}
}

function sha256Hex(data: Uint8Array | string): string {
	return new Bun.CryptoHasher('sha256').update(data).digest('hex');
}

/** The kit's source: the verified release when the process has a digest, else the unreleased build. */
async function kitSource(ctx: Context, draft: PanelDraft): Promise<KitSource> {
	if (ctx.digest === null) return unreleasedKitSource(ctx, draftServesV1(draft));
	return verifiedKitSource(ctx);
}

/** Is `key` an agent file the kit ships (not test material)? */
function shippedAgentKey(key: string): boolean {
	return !excludedFromKit(key.slice(AGENT_REL.length + 1));
}

/** One file outside the agent tree (a pin, a SOURCE_MANIFEST file): its sha256, or null when absent. */
async function censusFile(ctx: Context, key: string): Promise<string | null> {
	const read = await readBundleFile(join(ctx.treeRoot, key));
	if (read.kind === 'file') return sha256Hex(read.data);
	const absent = (await stat(join(ctx.treeRoot, key)).catch(() => null)) === null;
	if (absent && read.kind !== 'symlink') return null;
	throw new KitBuildError('not_regular_file', `kit refused (not_regular_file): ${key}`, [key]);
}

/**
 * The SOURCE_MANIFEST's single files THIS kit ships, read from the tree's own install.sh
 * (absent → none): the optional ones (the v1 sample) only for a draft that serves v1, exactly
 * as otherSourceFiles packs them — the census names what the kit carries, nothing more.
 */
async function sourceManifestFiles(ctx: Context, servesV1: boolean): Promise<string[]> {
	const read = await readBundleFile(join(ctx.treeRoot, INSTALL_SH_REL));
	if (read.kind !== 'file') return [];
	const constants = kitConstants(new TextDecoder().decode(read.data));
	return constants.sourceManifest
		.filter((entry) => entry.kind === 'file')
		.filter((entry) => servesV1 || !constants.sourceOptional.includes(entry.path))
		.map((entry) => entry.path);
}

/** The agent package as the kit ships it (no test material); an entry that is not a regular file refuses. */
async function agentCensus(ctx: Context): Promise<Record<string, string>> {
	const agent = await censusPublicationTree(ctx.treeRoot, PUBLICATION_AGENT_ROOT, shippedAgentKey);
	if (agent.irregular.length === 0) return agent.files;
	throw new KitBuildError(
		'not_regular_file',
		`kit refused (not_regular_file): ${agent.irregular.slice(0, 20).join(', ')}`,
		agent.irregular,
	);
}

/**
 * THE UNRELEASED KIT SOURCE (see the header): the census of exactly what the kit ships from the
 * tree, as it stands, and the marked id its digest gives. A stamped tree is an update awaiting
 * its restart — refused, never built unreleased.
 */
async function unreleasedKitSource(ctx: Context, servesV1: boolean): Promise<KitSource> {
	if (await treeIsStamped(ctx.treeRoot)) {
		throw new KitBuildError(
			'digest_mismatch',
			'kit refused (digest_mismatch): this process has no verified release but the tree on disk carries an install stamp (an update is waiting for its restart)',
		);
	}
	const agent = await agentCensus(ctx);
	const files: Record<string, string> = { ...agent };
	for (const key of new Set([...KIT_PIN_FILES, ...(await sourceManifestFiles(ctx, servesV1))])) {
		const sha = await censusFile(ctx, key);
		if (sha !== null) files[key] = sha;
	}
	const digest = unreleasedDigest(files, KIT_UNRELEASED_DIGEST_DOMAIN);
	const release = unreleasedReleaseId(ctx.version, digest);
	if (release === null || Object.keys(agent).length === 0) {
		throw new KitBuildError(
			'no_verified_release',
			"kit refused (no_verified_release): this tree has no agent package, or this engine's version does not make a release id",
		);
	}
	const manifest: PublicationManifest = { version: 1, digest, files };
	return { release, digest, manifest: async () => manifest };
}

function kitPaths(
	backupRoot: string,
	release: string,
	name: string,
): { dir: string; kit: string; sidecar: string } {
	const dir = join(backupRoot, API_BUILD_DIR, release, KITS_DIR);
	return { dir, kit: join(dir, `${name}.tar.gz`), sidecar: join(dir, `${name}.json`) };
}

/** The default judge: the agent's parseDraft in a child Bun inside the kit copy (kit.ts). */
async function judgeInChild(agentDir: string, draftPath: string): Promise<DraftVerdict> {
	const child = Bun.spawn(
		[process.execPath, '--no-install', '-e', draftJudgeProgram(agentDir, draftPath)],
		{
			cwd: agentDir,
			env: { ...v2DepsInstallEnv(agentDir), LC_ALL: 'C' },
			stdout: 'pipe',
			stderr: 'pipe',
			signal: AbortSignal.timeout(KIT_JUDGE_TIMEOUT_MS),
		},
	);
	const [code, out, err] = await Promise.all([
		child.exited,
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
	]);
	return draftVerdictFrom(out, code, err);
}

/** One manifested tree file, read without following a link and re-hashed against the manifest. */
async function verifiedFile(
	ctx: Context,
	manifest: PublicationManifest,
	key: string,
): Promise<{ data: Uint8Array; executable: boolean }> {
	const expected = manifest.files[key];
	if (expected === undefined) {
		throw new KitBuildError(
			'source_missing',
			`kit refused (source_missing): ${key} is not in this release's manifest`,
			[key],
		);
	}
	const read = await readBundleFile(join(ctx.treeRoot, key));
	if (read.kind !== 'file') {
		throw new KitBuildError('not_regular_file', `kit refused (not_regular_file): ${key}`, [key]);
	}
	if (sha256Hex(read.data) !== expected) {
		throw new KitBuildError('drift', `kit refused (drift): ${key} (modified)`, [key]);
	}
	return { data: read.data, executable: read.mode === 0o755 };
}

function mapBundleError(error: unknown): unknown {
	if (!(error instanceof ApiBundleError)) return error;
	const reason: KitBuildReason =
		error.reason === 'deps_symlink' ||
		error.reason === 'deps_unpinned' ||
		error.reason === 'not_regular_file'
			? error.reason
			: 'deps_install_failed';
	return new KitBuildError(
		reason,
		error.message.replace('Publication API bundle refused', 'kit refused'),
		error.paths,
	);
}

async function verifiedManifest(ctx: Context): Promise<PublicationManifest> {
	const verdict = await verifyKitSourceTree(ctx.treeRoot, ctx.digest ?? undefined);
	if (!verdict.ok) {
		const named = verdict.drift.slice(0, 20).join(', ');
		throw new KitBuildError(
			verdict.reason,
			`kit refused (${verdict.reason})${named === '' ? '' : `: ${named}`} — the kit ships only what the updater verified; on a checkout, \`bun run hostagent:pack\``,
			verdict.drift,
		);
	}
	const manifest = await readPublicationManifest(ctx.treeRoot);
	if (manifest === null || manifest.digest !== ctx.digest) {
		throw new KitBuildError(
			'digest_mismatch',
			'kit refused (digest_mismatch): the manifest is not the running release',
		);
	}
	return manifest;
}

async function devDependencyPresent(agentDir: string): Promise<string | null> {
	const pkg = JSON.parse(await readFile(join(agentDir, 'package.json'), 'utf8')) as {
		devDependencies?: Record<string, string>;
	};
	for (const dev of Object.keys(pkg.devDependencies ?? {})) {
		if ((await stat(join(agentDir, 'node_modules', dev)).catch(() => null)) !== null) return dev;
	}
	return null;
}

/** Everything the kit holds: verified source, a fresh production install, the judged draft. */
async function collect(
	ctx: Context,
	manifest: PublicationManifest,
	draft: PanelDraft,
	agentDir: string,
): Promise<{ files: KitFile[]; constants: KitConstants }> {
	const installSh = await verifiedFile(ctx, manifest, INSTALL_SH_REL);
	const constants = kitConstants(new TextDecoder().decode(installSh.data));
	const sourceFiles = await agentSourceFiles(ctx, manifest, agentDir, constants);
	const moduleFiles = await productionModules(ctx, manifest, agentDir, constants);
	const draftText = await judgedDraft(ctx, draft, agentDir);
	const others = await otherSourceFiles(ctx, manifest, constants, draftServesV1(draft));
	const files: KitFile[] = [
		{ path: constants.draftName, bytes: new TextEncoder().encode(draftText), executable: false },
		{ path: constants.installName, bytes: installSh.data, executable: true },
		...others,
		...sourceFiles,
		...moduleFiles,
	];
	return { files, constants };
}

const SIDECAR_MAX_BYTES = 64 * 1024;

/** Ensure a private directory exists with exact mode 0700 (never widened by process umask). */
async function ensurePrivateDir(dir: string): Promise<void> {
	await mkdir(dir, { recursive: true, mode: 0o700 });
	await chmod(dir, 0o700);
}

/** Open a path without following symlinks or blocking on FIFOs/devices; refuse non-regular files. */
async function openRegularRead(path: string) {
	let handle: Awaited<ReturnType<typeof open>>;
	try {
		handle = await open(path, FS.O_RDONLY | FS.O_NOFOLLOW | FS.O_NONBLOCK);
	} catch {
		// swallow:probe file absent, symlink, or unreadable; caller treats null as miss
		return null;
	}
	try {
		const info = await handle.stat();
		if (!info.isFile()) {
			await handle.close();
			return null;
		}
		return { handle, size: info.size };
	} catch {
		// swallow:probe handle stat failed; close and report absent
		await handle.close();
		return null;
	}
}

function concatChunks(chunks: readonly Uint8Array[], total: number): Uint8Array {
	const out = new Uint8Array(total);
	let offset = 0;
	for (const chunk of chunks) {
		out.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return out;
}

async function readChunksBounded(
	handle: Awaited<ReturnType<typeof open>>,
	maxBytes: number,
): Promise<Uint8Array | null> {
	const chunks: Uint8Array[] = [];
	let total = 0;
	const buf = new Uint8Array(Math.min(64 * 1024, Math.max(1, maxBytes + 1)));
	for (;;) {
		const { bytesRead } = await handle.read(buf, 0, buf.length, null);
		if (bytesRead === 0) return concatChunks(chunks, total);
		total += bytesRead;
		if (total > maxBytes) return null;
		chunks.push(buf.slice(0, bytesRead));
	}
}

/** Read a regular file (no symlinks/FIFOs) up to `maxBytes`; null when absent, irregular, or oversized. */
async function readRegularBounded(path: string, maxBytes: number): Promise<Uint8Array | null> {
	const opened = await openRegularRead(path);
	if (opened === null) return null;
	const { handle, size } = opened;
	try {
		if (size > maxBytes) return null;
		return await readChunksBounded(handle, maxBytes);
	} catch {
		// swallow:probe bounded read failed; caller treats null as cache miss
		return null;
	} finally {
		await handle.close();
	}
}

/** 1. the verified agent files (minus test material), written into the kit copy too. */
async function agentSourceFiles(
	ctx: Context,
	manifest: PublicationManifest,
	agentDir: string,
	constants: KitConstants,
): Promise<KitFile[]> {
	const sourceFiles: KitFile[] = [];
	for (const key of manifestKitFiles(manifest)) {
		if (!key.startsWith(`${PUBLICATION_AGENT_ROOT}/`)) continue;
		const inAgent = key.slice(AGENT_REL.length + 1);
		if (excludedFromKit(inAgent)) continue;
		const file = await verifiedFile(ctx, manifest, key);
		const dest = join(agentDir, inAgent);
		await ensurePrivateDir(dirname(dest));
		const mode = file.executable ? 0o700 : 0o600;
		await writeFile(dest, file.data, { mode });
		await chmod(dest, mode);
		sourceFiles.push({
			path: `${constants.sourceDir}/${key}`,
			bytes: file.data,
			executable: file.executable,
		});
	}
	return sourceFiles;
}

/**
 * 2. production node_modules, installed in the copy (the API bundles' installer). The
 *    lockfile is REQUIRED: bun accepts --frozen-lockfile with no lockfile and floats every
 *    version (api_bundles.ts lockfile_missing, the same rule).
 */
async function productionModules(
	ctx: Context,
	manifest: PublicationManifest,
	agentDir: string,
	constants: KitConstants,
): Promise<KitFile[]> {
	for (const input of ['package.json', 'bun.lock']) {
		if (manifest.files[`${AGENT_REL}/${input}`] === undefined) {
			throw new KitBuildError(
				'source_missing',
				`kit refused (source_missing): ${AGENT_REL}/${input} is not in this release — the agent's dependencies cannot be installed frozen without it`,
				[`${AGENT_REL}/${input}`],
			);
		}
	}
	try {
		await assertRegistryLockfile(agentDir);
		await ctx.installDeps(agentDir);
	} catch (error) {
		throw mapBundleError(error);
	}
	const dev = await devDependencyPresent(agentDir);
	if (dev !== null) {
		throw new KitBuildError(
			'dev_dependency',
			`kit refused (dev_dependency): node_modules holds the development dependency '${dev}'`,
			[dev],
		);
	}
	try {
		return await moduleKitFiles(agentDir, constants);
	} catch (error) {
		throw mapBundleError(error);
	}
}

/** The installed node_modules as kit files (none when nothing was installed). */
async function moduleKitFiles(agentDir: string, constants: KitConstants): Promise<KitFile[]> {
	const moduleFiles: KitFile[] = [];
	const top = await stat(join(agentDir, 'node_modules')).catch(() => null);
	if (top === null) return moduleFiles;
	for (const entry of await dependencyFiles(agentDir)) {
		const { data, mode } = await entry.load();
		moduleFiles.push({
			path: `${constants.sourceDir}/${AGENT_REL}/${entry.path}`,
			bytes: data,
			executable: mode === 0o755,
		});
	}
	return moduleFiles;
}

/** 3. the draft, judged by the code that goes into the kit; its file text. */
async function judgedDraft(ctx: Context, draft: PanelDraft, agentDir: string): Promise<string> {
	const draftText = kitDraftText(ctx, draft);
	await ensurePrivateDir(agentDir);
	const draftPath = join(agentDir, '.kit_draft.json');
	await writeFile(draftPath, draftText, { mode: 0o600 });
	await chmod(draftPath, 0o600);
	let verdict: DraftVerdict;
	try {
		verdict = await ctx.judge(agentDir, draftPath);
	} catch (error) {
		if (error instanceof PackRefused)
			throw new KitBuildError('draft_refused', `kit refused (draft_refused): ${error.message}`);
		throw error;
	}
	if (verdict.instance !== draft.instance || verdict.servesV1 !== draftServesV1(draft)) {
		throw new KitBuildError(
			'draft_refused',
			"kit refused (draft_refused): the agent's parseDraft read another instance or API set",
		);
	}
	return draftText;
}

/** 4. the other SOURCE_MANIFEST files (the v1 sample only for a draft that serves v1). */
async function otherSourceFiles(
	ctx: Context,
	manifest: PublicationManifest,
	constants: KitConstants,
	servesV1: boolean,
): Promise<KitFile[]> {
	const others: KitFile[] = [];
	for (const entry of constants.sourceManifest) {
		if (entry.kind !== 'file') continue;
		if (constants.sourceOptional.includes(entry.path) && !servesV1) continue;
		const file = await verifiedFile(ctx, manifest, entry.path);
		others.push({
			path: `${constants.sourceDir}/${entry.path}`,
			bytes: file.data,
			executable: file.executable,
		});
	}
	return others;
}

const SIDECAR_TEXT_KEYS = [
	'name',
	'instance',
	'release',
	'digest',
	'draft_sha256',
	'sha256',
	'built_at',
] as const;

function hasValidSidecarHeader(rec: Record<string, unknown>): boolean {
	return rec.version === 1 && typeof rec.size === 'number' && Number.isFinite(rec.size);
}

function isSidecar(value: unknown): value is Sidecar {
	if (!isJsonObject(value) || !hasValidSidecarHeader(value)) return false;
	return (
		SIDECAR_TEXT_KEYS.every((key) => typeof value[key] === 'string') &&
		SHA256_HEX.test(value.sha256 as string)
	);
}

async function readSidecar(path: string): Promise<Sidecar | null> {
	const bytes = await readRegularBounded(path, SIDECAR_MAX_BYTES);
	if (bytes === null) return null;
	try {
		const value: unknown = JSON.parse(new TextDecoder().decode(bytes));
		return isSidecar(value) ? value : null;
	} catch {
		return null;
	}
}

async function fileSha256(path: string): Promise<string | null> {
	const opened = await openRegularRead(path);
	if (opened === null) return null;
	const { handle } = opened;
	try {
		const hasher = new Bun.CryptoHasher('sha256');
		const buf = new Uint8Array(64 * 1024);
		for (;;) {
			const { bytesRead } = await handle.read(buf, 0, buf.length, null);
			if (bytesRead === 0) break;
			hasher.update(bytesRead === buf.length ? buf : buf.subarray(0, bytesRead));
		}
		return hasher.digest('hex');
	} catch {
		return null;
	} finally {
		await handle.close();
	}
}

function kitOf(sidecar: Sidecar, file: string): PanelKit {
	return {
		name: sidecar.name,
		instance: sidecar.instance,
		release: sidecar.release,
		kind: releaseKindOfId(sidecar.release) === 'unreleased' ? 'unreleased' : 'verified',
		sha256: sidecar.sha256,
		size: sidecar.size,
		built_at: sidecar.built_at,
		file_name: kitFileName(sidecar.instance),
		file,
	};
}

/**
 * The cached kit of `name` for THIS release and THESE draft bytes, re-hashed — or null (none,
 * stale, or altered on disk). Never builds. With no verified release, "this release" is the
 * unreleased build of the kit's source AS IT STANDS (its census is taken here: about a hundred
 * small files), so a kit built from an earlier state of the tree is not this one.
 */
export async function cachedPanelKit(
	name: string,
	draft: PanelDraft,
	seams: KitBuildSeams = {},
): Promise<PanelKit | null> {
	const ctx = resolveContext(seams);
	const source = await kitSourceOrNull(ctx, draft);
	return source === null ? null : cachedKitOf(name, draft, ctx, source);
}

async function cachedKitOf(
	name: string,
	draft: PanelDraft,
	ctx: Context,
	source: KitSource,
): Promise<PanelKit | null> {
	const paths = kitPaths(ctx.backupRoot, source.release, name);
	const sidecar = await readSidecar(paths.sidecar);
	const want = {
		name,
		release: source.release,
		digest: source.digest,
		draftText: kitDraftText(ctx, draft),
	};
	if (sidecar === null || !sidecarIsCurrent(sidecar, want)) return null;
	return (await fileSha256(paths.kit)) === sidecar.sha256 ? kitOf(sidecar, paths.kit) : null;
}

/** This tree's kit source, or null (a tree that can name none has no cached kit). */
async function kitSourceOrNull(ctx: Context, draft: PanelDraft): Promise<KitSource | null> {
	try {
		return await kitSource(ctx, draft);
	} catch (error) {
		if (error instanceof KitBuildError) return null;
		throw error;
	}
}

/** Was this sidecar written for THIS name, release, source digest and draft bytes? */
function sidecarIsCurrent(
	sidecar: Sidecar,
	want: { name: string; release: string; digest: string; draftText: string },
): boolean {
	return (
		sidecar.name === want.name &&
		sidecar.release === want.release &&
		sidecar.digest === want.digest &&
		sidecar.draft_sha256 === sha256Hex(want.draftText)
	);
}

/** The mark an unreleased build's kit carries (kit.ts KIT_UNRELEASED_NAME); none for a verified one. */
function unreleasedMark(release: string): KitFile[] {
	if (releaseKindOfId(release) !== 'unreleased') return [];
	const bytes = new TextEncoder().encode(`${release}\n`);
	return [{ path: KIT_UNRELEASED_NAME, bytes, executable: false }];
}

async function buildFresh(
	name: string,
	draft: PanelDraft,
	ctx: Context,
	source: KitSource,
): Promise<PanelKit> {
	const release = source.release;
	const manifest = await source.manifest();
	const paths = kitPaths(ctx.backupRoot, release, name);
	const buildRoot = join(ctx.backupRoot, API_BUILD_DIR);
	const releaseDir = join(buildRoot, release);
	await ensurePrivateDir(buildRoot);
	await ensurePrivateDir(releaseDir);
	await ensurePrivateDir(paths.dir);
	await rm(paths.sidecar, { force: true });
	// The kit copy IS the install dir, directly under the release dir: the installer's env puts
	// the shared cache at <build root>/.bun_install_cache (api_bundles.ts v2DepsInstallEnv).
	const scratch = join(dirname(paths.dir), `kit_src_${randomUUID()}`);
	await ensurePrivateDir(scratch);
	const tmp = `${paths.kit}.tmp-${randomUUID()}`;
	try {
		const { files, constants } = await collect(ctx, manifest, draft, scratch);
		let kit: { bytes: Uint8Array; sha256: string };
		try {
			kit = await buildKit([...unreleasedMark(release), ...files], constants);
		} catch (error) {
			if (error instanceof PackRefused)
				throw new KitBuildError('kit_refused', `kit refused (kit_refused): ${error.message}`);
			throw error;
		}
		await writeFile(tmp, kit.bytes, { mode: 0o600 });
		if ((await fileSha256(tmp)) !== kit.sha256) {
			throw new KitBuildError(
				'write_mismatch',
				'kit refused (write_mismatch): the file on disk is not what was written',
			);
		}
		await rename(tmp, paths.kit);
		const sidecar: Sidecar = {
			version: 1,
			name,
			instance: draft.instance,
			release,
			digest: source.digest,
			draft_sha256: sha256Hex(kitDraftText(ctx, draft)),
			sha256: kit.sha256,
			size: kit.bytes.length,
			built_at: new Date().toISOString(),
		};
		const sidecarTmp = `${paths.sidecar}.tmp-${randomUUID()}`;
		await writeFile(sidecarTmp, `${JSON.stringify(sidecar, null, '\t')}\n`, { mode: 0o600 });
		await rename(sidecarTmp, paths.sidecar);
		return kitOf(sidecar, paths.kit);
	} finally {
		await rm(tmp, { force: true });
		await rm(scratch, { recursive: true, force: true });
	}
}

/**
 * The kit of `name` for the release this process runs — its verified release, or (only when the
 * caller allows it) the unreleased build of its own tree: the cache, or a fresh build. Throws
 * KitBuildError.
 */
export async function buildPanelKit(
	name: string,
	draft: PanelDraft,
	seams: KitBuildSeams = {},
	options: KitBuildOptions = {},
): Promise<PanelKit> {
	const ctx = resolveContext(seams);
	if (ctx.digest === null) return buildUnreleasedKit(name, draft, ctx, options);
	const source = verifiedKitSource(ctx);
	return sharedKitBuild(ctx, source.release, name, draft, () => kitFrom(name, draft, ctx, source));
}

/** A process with a digest: its verified release, whose manifest is re-proved on every read. */
function verifiedKitSource(ctx: Context): KitSource {
	return {
		release: releaseOf(ctx),
		digest: ctx.digest as string,
		manifest: () => verifiedManifest(ctx),
	};
}

/**
 * THE CALLER RULE, before anything is read: a process with no verified release builds a kit only
 * where it is allowed (root's build_kit). The build is registered in flight BEFORE its census
 * (under UNRELEASED_IN_FLIGHT, its id not known yet), so a removal started right after still waits.
 */
function buildUnreleasedKit(
	name: string,
	draft: PanelDraft,
	ctx: Context,
	options: KitBuildOptions,
): Promise<PanelKit> {
	if (options.allowUnreleased !== true) {
		throw new KitBuildError(
			'unreleased_not_allowed',
			'kit refused (unreleased_not_allowed): this work system has no verified release — the kit of an unreleased build is built only by the root user from the panel (Build kit)',
		);
	}
	return sharedKitBuild(ctx, UNRELEASED_IN_FLIGHT, name, draft, async () =>
		kitFrom(name, draft, ctx, await unreleasedKitSource(ctx, draftServesV1(draft))),
	);
}

/** The in-flight slot of an unreleased build (not a release id: no cache dir is ever named so). */
const UNRELEASED_IN_FLIGHT = 'unreleased';

function inFlightPrefix(ctx: Context, release: string, name: string): string {
	return `${ctx.backupRoot}\u0000${release}\u0000${name}\u0000`;
}

/** One build per backupRoot + release + name + DRAFT at a time (kitBuildsInFlight). */
function sharedKitBuild(
	ctx: Context,
	release: string,
	name: string,
	draft: PanelDraft,
	build: () => Promise<PanelKit>,
): Promise<PanelKit> {
	// keyed by the DRAFT too: a build of a removed-and-recreated name is never another draft's
	const key = `${inFlightPrefix(ctx, release, name)}${sha256Hex(kitDraftText(ctx, draft))}`;
	const running = kitBuildsInFlight.get(key);
	if (running !== undefined) return running;
	const job = build().finally(() => kitBuildsInFlight.delete(key));
	kitBuildsInFlight.set(key, job);
	return job;
}

/** The cache or a fresh build, from a named source. */
async function kitFrom(
	name: string,
	draft: PanelDraft,
	ctx: Context,
	source: KitSource,
): Promise<PanelKit> {
	await source.manifest(); // a cache hit is re-proved like a build (the tree may have drifted)
	return (
		(await cachedKitOf(name, draft, ctx, source)) ?? (await buildFresh(name, draft, ctx, source))
	);
}

/** The kit's bytes, re-hashed at read time (null when it is gone, irregular, or altered). */
export async function readPanelKit(kit: PanelKit): Promise<Uint8Array | null> {
	const bytes = await readRegularBounded(kit.file, Math.max(0, kit.size));
	if (bytes === null) return null;
	return sha256Hex(bytes) === kit.sha256 ? bytes : null;
}

/**
 * Removes the cached kit of `name` (a removed or paired draft): this release's, or — with no
 * verified release — the kit of EVERY unreleased build still cached (the tree may have moved on
 * since it was built; nothing is hashed to find them). Never throws.
 */
export async function removePanelKit(name: string, seams: KitBuildSeams = {}): Promise<void> {
	try {
		const ctx = resolveContext(seams);
		const slot = ctx.digest === null ? UNRELEASED_IN_FLIGHT : releaseOf(ctx);
		// a build of this name still running would land its kit AFTER the removal: wait for it
		const prefix = inFlightPrefix(ctx, slot, name);
		const running = [...kitBuildsInFlight]
			.filter(([key]) => key.startsWith(prefix))
			.map(([, job]) => job);
		await Promise.allSettled(running);
		for (const release of ctx.digest === null ? await unreleasedCacheDirs(ctx) : [slot]) {
			const paths = kitPaths(ctx.backupRoot, release, name);
			await rm(paths.kit, { force: true });
			await rm(paths.sidecar, { force: true });
		}
	} catch {
		// nothing names a release here: there is no cache to remove
	}
}

/** The unreleased release dirs in the build cache. */
async function unreleasedCacheDirs(ctx: Context): Promise<string[]> {
	const onDisk = await readdir(join(ctx.backupRoot, API_BUILD_DIR)).catch(() => [] as string[]);
	return onDisk.filter((dir) => UNRELEASED_RELEASE_ID.test(dir));
}
