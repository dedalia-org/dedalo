/**
 * publication_host_unreleased_build_native — the UNRELEASED BUILD of the Publication APIs
 * (owner decision 2026-11-29; src/core/publication_host/unreleased_build.ts, release_id.ts;
 * WC-2026-11-29-publication-api-unreleased-build).
 *
 * A work system with no verified release (a git checkout) builds the API bundles from its OWN
 * tree and pushes them marked. Pinned, by outcome:
 *  - THE DIGEST IS THE BYTES BUNDLED: the id's digest7 is recomputed HERE, with this file's own
 *    hashing, from the files the agent's own reader extracts out of the built bundles;
 *  - the id is MARKED, and the two grammars are disjoint (neither kind reads as the other);
 *    the agent's spelling is the engine's union;
 *  - one byte changes the id; a tolerated file (`.env`, the v1 operator config) neither ships
 *    nor moves it; an uncommitted (never-committed) tree builds — there is no git in the rule;
 *  - a file edited between the census and the pack is `drift`, named, no bundle left; a
 *    corrupted cached bundle is never served; a link in the API tree refuses;
 *  - THE VERIFIED PATH IS UNCHANGED when a digest exists: same id, a drifted or manifest-less
 *    verified tree still refuses and never becomes "unreleased";
 *  - only a caller that ALLOWS it pushes an unreleased build (root's push_apis); the
 *    confirmed-boot hook and any other apply are refused whole, nothing dialled;
 *  - the panel says the kind before any round, names a host's marked id as unreleased, and the
 *    push sentence says which kind was pushed;
 *  - THIS checkout (no install stamp) resolves an unreleased target through the production deps.
 *
 * Hermetic: scratch trees and backup roots under the OS temp dir.
 */

import { afterAll, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import {
	appendFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { extractBundle } from '../../publication/host_agent/src/releases/ustar.ts';
import { projectRoot } from '../../src/config/env.ts';
import { pushMessage } from '../../src/core/area_maintenance/widgets/publication_hosts.ts';
import { AGENT_RELEASE_ID } from '../../src/core/publication_host/agent_client.ts';
import {
	API_BUILD_DIR,
	API_BUNDLE_CACHE_KEEP,
	ApiBundleError,
	type ApiBundleSeams,
	apiBuildPaths,
	buildApiBundle,
	PUBLICATION_RELEASE_ID,
} from '../../src/core/publication_host/api_bundles.ts';
import {
	type AgentApiReleases,
	type ApiName,
	type ApiReconcileDeps,
	type ApiRuntimeEntry,
	apiLockstepPanel,
	CONFIRM_HOOK_ACTOR,
	defaultApiReconcileDeps,
	engineReleaseKind,
	reconcilePublicationApis,
	resolveTargetRelease,
	type TargetRelease,
	triggerPublicationApiPush,
	UNRELEASED_NEEDS_ROOT_PUSH,
} from '../../src/core/publication_host/api_reconcile.ts';
import {
	ANY_RELEASE_ID,
	releaseKindOfId,
	UNRELEASED_RELEASE_ID,
	VERIFIED_RELEASE_ID,
} from '../../src/core/publication_host/release_id.ts';
import {
	censusUnreleasedBuild,
	UNRELEASED_DIGEST_DOMAIN,
} from '../../src/core/publication_host/unreleased_build.ts';
import { INSTALL_STAMP_PATH, INSTALLED_DIGEST } from '../../src/core/update/install_stamp.ts';
import { writePublicationManifest } from '../../src/core/update/publication_manifest.ts';
import { DEDALO_DATA_VERSION, formatVersion } from '../../src/core/update/version.ts';

const scratch = mkdtempSync(join(tmpdir(), 'dd_pubapi_unreleased_'));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const LIMITS = { maxBytes: 1 << 24, maxEntries: 10_000, maxPathLength: 1024 };
const AGENT_RESERVED = {
	v1: ['.bundle_sha256', 'config_api/server_config_api.php'],
	v2: ['.bundle_sha256', '.env', '.env.local', '.env.production', '.env.production.local'],
} as const;

type TreeFiles = Record<string, string>;
const V1_FILES: TreeFiles = {
	'json/index.php': '<?php // v1 entry',
	'common/utils.php': '<?php // utils',
	'config_api/server_config_headers.php': '<?php // tracked default headers',
};
const V2_FILES: TreeFiles = {
	'package.json': '{"name":"dedalo-publication-api-v2","version":"2.1.0"}',
	'bun.lock': '{"lockfileVersion":1,"packages":{}}',
	'src/index.ts': 'export {};\n',
};
const VERIFIED_DIGEST = `a1b2c3d${'0'.repeat(57)}`;

let seq = 0;
function freshDir(label: string): string {
	seq += 1;
	const dir = join(scratch, `${label}_${seq}`);
	mkdirSync(dir, { recursive: true });
	return dir;
}

function writeApi(root: string, api: ApiName, files: TreeFiles): void {
	for (const [rel, text] of Object.entries(files)) {
		const abs = join(root, 'publication/server_api', api, rel);
		mkdirSync(dirname(abs), { recursive: true });
		writeFileSync(abs, text);
	}
}

/** A CHECKOUT: the API files and nothing else — no install stamp, no manifest, no git. */
function checkout(v1: TreeFiles = V1_FILES, v2: TreeFiles = V2_FILES): string {
	const root = freshDir('checkout');
	writeApi(root, 'v1', v1);
	writeApi(root, 'v2', v2);
	return root;
}

/** An INSTALLED tree: the same files, the install stamp, and the extract-time manifest. */
async function installed(withManifest = true): Promise<string> {
	const root = checkout();
	const stamp = join(root, INSTALL_STAMP_PATH);
	mkdirSync(dirname(stamp), { recursive: true });
	writeFileSync(stamp, JSON.stringify({ digest: VERIFIED_DIGEST, channel: 'master' }));
	if (withManifest) await writePublicationManifest(root, VERIFIED_DIGEST);
	return root;
}

/** A stand-in `bun install` (an empty lockfile installs nothing but the directory). */
function fakeInstall(extra?: () => void): (depsDir: string) => Promise<void> {
	return async (depsDir) => {
		mkdirSync(join(depsDir, 'node_modules/zod'), { recursive: true });
		writeFileSync(join(depsDir, 'node_modules/zod/index.js'), 'module.exports = {};');
		extra?.();
	};
}

function seams(treeRoot: string, over: ApiBundleSeams = {}): ApiBundleSeams {
	return {
		treeRoot,
		backupRoot: freshDir('backup'),
		digest: null,
		version: '7.0.0',
		installDeps: fakeInstall(),
		...over,
	};
}

async function refusal(pending: Promise<unknown>): Promise<ApiBundleError> {
	try {
		await pending;
	} catch (error) {
		expect(error).toBeInstanceOf(ApiBundleError);
		return error as ApiBundleError;
	}
	throw new Error('expected an ApiBundleError; the build succeeded');
}

/** What the AGENT'S OWN reader extracts: tree path → file bytes (node_modules left out). */
async function extractedSources(file: string, api: ApiName): Promise<Record<string, Buffer>> {
	const dir = freshDir('extract');
	await extractBundle(Bun.file(file).stream(), dir, LIMITS, AGENT_RESERVED[api]);
	const out: Record<string, Buffer> = {};
	for (const rel of readdirSync(dir, { recursive: true }) as string[]) {
		if (rel.split('/')[0] === 'node_modules' || !statSync(join(dir, rel)).isFile()) continue;
		out[`publication/server_api/${api}/${rel}`] = readFileSync(join(dir, rel));
	}
	return out;
}

/** THIS FILE'S OWN spelling of the census digest — the rule, not a call into the engine. */
function digestOfBytes(files: Readonly<Record<string, Buffer | string>>): string {
	const hash = createHash('sha256').update(`${UNRELEASED_DIGEST_DOMAIN}\n`);
	for (const key of Object.keys(files).sort()) {
		const sha = createHash('sha256')
			.update(files[key] as Buffer)
			.digest('hex');
		hash.update(`${key}\u0000${sha}\n`);
	}
	return hash.digest('hex');
}

function digest7Of(releaseId: string): string {
	return (releaseId.split('_')[1] as string).slice(0, 7);
}

describe('the release id grammar — an unreleased build and a verified release never read as each other', () => {
	const verified = '7.0.3_a1b2c3d';
	const marked = '7.0.3_a1b2c3d-unreleased';

	test('the two grammars are disjoint; the union is exactly the two', () => {
		expect(releaseKindOfId(verified)).toBe('verified');
		expect(releaseKindOfId(marked)).toBe('unreleased');
		expect(VERIFIED_RELEASE_ID.test(marked)).toBe(false);
		expect(UNRELEASED_RELEASE_ID.test(verified)).toBe(false);
		expect(PUBLICATION_RELEASE_ID.test(marked)).toBe(false);
		for (const id of [verified, marked]) expect(ANY_RELEASE_ID.test(id)).toBe(true);
		for (const bad of [
			`${marked}x`,
			`${marked}-unreleased`,
			'7.0.3_a1b2c3d_unreleased',
			'7.0.3_unreleased',
			'7.0.3_a1b2c3d-UNRELEASED',
			`${marked}/..`,
			'',
		]) {
			expect(releaseKindOfId(bad)).toBeNull();
			expect(ANY_RELEASE_ID.test(bad)).toBe(false);
		}
		expect(releaseKindOfId(null)).toBeNull();
	});

	test("the agent's grammar (its own spelling, read from its source: the module loads the agent's config) is the engine's union; the engine's agent client uses it", () => {
		const store = readFileSync(
			join(projectRoot, 'publication/host_agent/src/releases/store.ts'),
			'utf8',
		);
		const spelled = /^export const RELEASE_ID = \/(.+)\/;$/m.exec(store);
		expect(spelled?.[1]).toBe(ANY_RELEASE_ID.source);
		expect(AGENT_RELEASE_ID.source).toBe(ANY_RELEASE_ID.source);
	});
});

describe('the unreleased build — the digest is the bytes bundled', () => {
	test('a checkout builds v1 and v2 under ONE marked id whose digest7 is the digest of exactly the files the agent extracts', async () => {
		const s = seams(checkout());
		const v1 = await buildApiBundle('v1', s);
		const v2 = await buildApiBundle('v2', s);
		expect(v2.releaseId).toBe(v1.releaseId);
		expect(releaseKindOfId(v1.releaseId)).toBe('unreleased');
		expect(v1.releaseId).toMatch(/^7\.0\.0_[0-9a-f]{7}-unreleased$/);
		const shipped = {
			...(await extractedSources(v1.file, 'v1')),
			...(await extractedSources(v2.file, 'v2')),
		};
		expect(Object.keys(shipped).sort()).toEqual(
			[
				...Object.keys(V1_FILES).map((rel) => `publication/server_api/v1/${rel}`),
				...Object.keys(V2_FILES).map((rel) => `publication/server_api/v2/${rel}`),
			].sort(),
		);
		expect(digest7Of(v1.releaseId)).toBe(digestOfBytes(shipped).slice(0, 7));
		expect(v1.file).toBe(apiBuildPaths(s.backupRoot as string, v1.releaseId, 'v1').bundle);
	});

	test('one changed byte is another id; the same bytes are the same id', async () => {
		const a = await buildApiBundle('v1', seams(checkout()));
		const again = await buildApiBundle('v1', seams(checkout()));
		const edited = await buildApiBundle(
			'v1',
			seams(checkout({ ...V1_FILES, 'json/index.php': '<?php // v1 entrY' })),
		);
		expect(again.releaseId).toBe(a.releaseId);
		expect(edited.releaseId).not.toBe(a.releaseId);
		// a v2 byte moves the id too: ONE id names the whole API tree
		const v2Edited = await buildApiBundle(
			'v1',
			seams(checkout(V1_FILES, { ...V2_FILES, 'src/index.ts': 'export { };\n' })),
		);
		expect(v2Edited.releaseId).not.toBe(a.releaseId);
	});

	test('tolerated operator files (.env, the v1 config, node_modules) neither ship nor move the id', async () => {
		const plain = await buildApiBundle('v1', seams(checkout()));
		const tree = checkout(
			{ ...V1_FILES, 'config_api/server_config_api.php': '<?php $pw = 1;' },
			{ ...V2_FILES, '.env': 'SECRET=1', 'node_modules/x/index.js': 'x' },
		);
		const s = seams(tree);
		const v1 = await buildApiBundle('v1', s);
		const v2 = await buildApiBundle('v2', s);
		expect(v1.releaseId).toBe(plain.releaseId);
		const shipped = Object.keys({
			...(await extractedSources(v1.file, 'v1')),
			...(await extractedSources(v2.file, 'v2')),
		});
		expect(shipped.some((key) => /server_config_api\.php$|\.env$/.test(key))).toBe(false);
	});

	test('the build cache keeps the newest release dirs whatever their kind: unreleased builds do not pile up', async () => {
		const backupRoot = freshDir('backup');
		const ids: string[] = [];
		for (let i = 0; i <= API_BUNDLE_CACHE_KEEP; i++) {
			const tree = checkout({ ...V1_FILES, 'json/index.php': `<?php // build ${i}` });
			ids.push((await buildApiBundle('v1', seams(tree, { backupRoot }))).releaseId);
			await Bun.sleep(15);
		}
		expect(new Set(ids).size).toBe(API_BUNDLE_CACHE_KEEP + 1);
		const kept = readdirSync(join(backupRoot, API_BUILD_DIR)).sort();
		expect(kept).toEqual(ids.slice(1).sort());
	});

	test('a bad version is refused (no id is invented)', async () => {
		const err = await refusal(buildApiBundle('v1', seams(checkout(), { version: 'seven' })));
		expect(err.reason).toBe('no_verified_release');
	});
});

describe('tamper — nothing ships under a digest that does not cover it', () => {
	test('a file edited between the census and the pack is drift, named, and leaves no bundle', async () => {
		const tree = checkout();
		const before = await censusUnreleasedBuild(tree, '7.0.0');
		if (!before.ok) throw new Error('fixture: the census refused');
		const s = seams(tree, {
			installDeps: fakeInstall(() =>
				appendFileSync(join(tree, 'publication/server_api/v2/src/index.ts'), '// late'),
			),
		});
		const err = await refusal(buildApiBundle('v2', s));
		expect(err.reason).toBe('drift');
		expect(err.paths).toEqual(['publication/server_api/v2/src/index.ts']);
		const paths = apiBuildPaths(s.backupRoot as string, before.releaseId, 'v2');
		expect(existsSync(paths.bundle)).toBe(false);
		expect(existsSync(paths.sidecar)).toBe(false);
	});

	test('a corrupted cached bundle is never served: the build re-hashes and rebuilds the same bytes', async () => {
		const s = seams(checkout());
		const first = await buildApiBundle('v1', s);
		const good = readFileSync(first.file);
		writeFileSync(first.file, Buffer.concat([good.subarray(0, good.length - 1), Buffer.from('X')]));
		const second = await buildApiBundle('v1', s);
		expect(second.sha256).toBe(first.sha256);
		expect(createHash('sha256').update(readFileSync(second.file)).digest('hex')).toBe(first.sha256);
	});

	test('a symbolic link in the API tree refuses the whole build, named — it is never followed or hashed', async () => {
		const tree = checkout();
		symlinkSync('/etc/hosts', join(tree, 'publication/server_api/v1/json/link.php'));
		const s = seams(tree);
		const err = await refusal(buildApiBundle('v1', s));
		expect(err.reason).toBe('not_regular_file');
		expect(err.paths).toEqual(['publication/server_api/v1/json/link.php']);
		expect(existsSync(join(s.backupRoot as string, API_BUILD_DIR))).toBe(false);
	});

	test('an empty API tree refuses', async () => {
		const err = await refusal(buildApiBundle('v1', seams(freshDir('empty'))));
		expect(err.reason).toBe('empty_api');
	});
});

describe('the verified path is unchanged when a digest exists', () => {
	test('a verified tree builds under the VERIFIED id, never a marked one', async () => {
		const bundle = await buildApiBundle(
			'v1',
			seams(await installed(), { digest: VERIFIED_DIGEST }),
		);
		expect(bundle.releaseId).toBe('7.0.0_a1b2c3d');
		expect(releaseKindOfId(bundle.releaseId)).toBe('verified');
	});

	test('a verified tree that fails its checks REFUSES — drift and a missing manifest never become an unreleased build', async () => {
		const drifted = await installed();
		appendFileSync(join(drifted, 'publication/server_api/v1/json/index.php'), '\n// edited');
		const s = seams(drifted, { digest: VERIFIED_DIGEST });
		expect((await refusal(buildApiBundle('v1', s))).reason).toBe('drift');
		expect(existsSync(join(s.backupRoot as string, API_BUILD_DIR))).toBe(false);
		const bare = seams(await installed(false), { digest: VERIFIED_DIGEST });
		expect((await refusal(buildApiBundle('v1', bare))).reason).toBe('missing_manifest');
	});

	test('a STAMPED tree under a digest-less process (an update awaiting its restart) is refused, not built unreleased', async () => {
		const tree = await installed();
		expect(await censusUnreleasedBuild(tree, '7.0.0')).toEqual({
			ok: false,
			reason: 'digest_mismatch',
			paths: [],
		});
		expect((await refusal(buildApiBundle('v1', seams(tree)))).reason).toBe('digest_mismatch');
	});

	test('resolveTargetRelease: a digest is judged by its manifest even when an unreleased builder is offered', async () => {
		let censused = 0;
		const target = await resolveTargetRelease({
			version: '7.0.3',
			digest: 'a'.repeat(64),
			verify: async () => ({ ok: false as const, drift: [], reason: 'missing_manifest' as const }),
			unreleased: async () => {
				censused += 1;
				return censusUnreleasedBuild(checkout(), '7.0.3');
			},
		});
		expect(target).toEqual({ releaseId: null, refused: 'v2: missing_manifest', kind: 'verified' });
		expect(censused).toBe(0);
	});
});

// ── the reconciler ───────────────────────────────────────────────────────────────────

const NOW = '2026-11-29T12:00:00.000Z';
const OLD = '7.0.2_0f0f0f0';
const MARKED = '7.0.3_a1b2c3d-unreleased';

function held(current: string | null): AgentApiReleases {
	return { v1: { current, previous: null }, v2: { current, previous: null } };
}

function harness(target: TargetRelease, hostCurrent: string | null = OLD, bundleRelease = MARKED) {
	const calls = { status: 0, bundle: [] as ApiName[], install: [] as string[] };
	const recorded = new Map<string, ApiRuntimeEntry>();
	const deps: ApiReconcileDeps = {
		target: async () => target,
		hostNames: () => ['www'],
		agentApis: async () => {
			calls.status += 1;
			return { apis: held(hostCurrent), served: ['v1', 'v2'] };
		},
		bundle: async (api) => {
			calls.bundle.push(api);
			return {
				releaseId: bundleRelease,
				file: `/nonexistent/${api}.tar.gz`,
				sha256: 'a'.repeat(64),
			};
		},
		install: async (name, api, bundle, mode) => {
			calls.install.push(`${name}:${api}:${mode}:${bundle.releaseId}`);
		},
		record: async (name, api, entry) => {
			recorded.set(`${name}:${api}`, entry);
		},
		now: () => NOW,
	};
	return { deps, calls, recorded };
}

const UNRELEASED_TARGET: TargetRelease = { releaseId: MARKED, refused: null, kind: 'unreleased' };

describe('who may push an unreleased build', () => {
	test('resolveTargetRelease with no digest: the census of the tree, marked — or its refusal, named', async () => {
		const tree = checkout();
		const target = await resolveTargetRelease({
			version: '7.0.0',
			digest: null,
			verify: async () => {
				throw new Error('a checkout has no manifest to verify');
			},
			unreleased: () => censusUnreleasedBuild(tree, '7.0.0'),
		});
		expect(target.kind).toBe('unreleased');
		expect(releaseKindOfId(target.releaseId)).toBe('unreleased');
		expect(target.refused).toBeNull();

		symlinkSync('/etc/hosts', join(tree, 'publication/server_api/v2/src/link.ts'));
		const refused = await resolveTargetRelease({
			version: '7.0.0',
			digest: null,
			verify: async () => ({ ok: true as const }),
			unreleased: () => censusUnreleasedBuild(tree, '7.0.0'),
		});
		expect(refused).toEqual({
			releaseId: null,
			refused: 'unreleased: not_regular_file: publication/server_api/v2/src/link.ts',
			kind: 'unreleased',
		});
	});

	test("root's explicit push (allowUnreleased) installs the marked id on the host, v2 then v1", async () => {
		const h = harness(UNRELEASED_TARGET);
		const report = await reconcilePublicationApis(
			{ apply: true, actor: 'dedalo_user:-1', allowUnreleased: true },
			h.deps,
		);
		expect(report.release).toBe(MARKED);
		expect(report.kind).toBe('unreleased');
		expect(report.refused).toBeNull();
		expect(h.calls.install).toEqual([`www:v2:install:${MARKED}`, `www:v1:install:${MARKED}`]);
		expect(h.recorded.get('www:v2')).toEqual({
			state: 'ok',
			release: MARKED,
			error: null,
			at: NOW,
		});
	});

	test('any other APPLY round is refused whole: nothing dialled, nothing built, nothing installed', async () => {
		const h = harness(UNRELEASED_TARGET);
		const report = await reconcilePublicationApis(
			{ apply: true, actor: CONFIRM_HOOK_ACTOR },
			h.deps,
		);
		expect(report).toMatchObject({
			release: null,
			kind: 'unreleased',
			refused: UNRELEASED_NEEDS_ROOT_PUSH,
		});
		expect(h.calls).toEqual({ status: 0, bundle: [], install: [] });
		expect(report.hosts[0]?.v2).toEqual({
			action: 'none',
			result: 'skipped',
			error: UNRELEASED_NEEDS_ROOT_PUSH,
		});
	});

	test('the confirmed-boot hook never allows it', async () => {
		const seen: unknown[] = [];
		triggerPublicationApiPush({ smokeBoot: false }, async (opts) => {
			seen.push(opts);
			return { release: null, kind: null, refused: null, hosts: [] };
		});
		await Bun.sleep(1);
		expect(seen).toEqual([{ apply: true, actor: CONFIRM_HOOK_ACTOR }]);
	});

	test('a target that MISSTATES its kind cannot slip a marked id through: the id is read too', async () => {
		const lying = { releaseId: MARKED, refused: null, kind: 'verified' } as TargetRelease;
		const h = harness(lying);
		const report = await reconcilePublicationApis({ apply: true, actor: 'dedalo_user:7' }, h.deps);
		expect(report.refused).toBe(UNRELEASED_NEEDS_ROOT_PUSH);
		expect(h.calls.install).toEqual([]);
	});

	test('a DRY round is never refused: it reports the lag and sends nothing', async () => {
		const h = harness(UNRELEASED_TARGET);
		const report = await reconcilePublicationApis(
			{ apply: false, actor: 'system:reconcile' },
			h.deps,
		);
		expect(report).toMatchObject({ release: MARKED, kind: 'unreleased', refused: null });
		expect(report.hosts[0]?.v2).toEqual({ action: 'install', result: 'dry_run' });
		expect(h.calls.install).toEqual([]);
	});

	test('a tree that changed between the round and the build is drift — the stale id installs nothing', async () => {
		const h = harness(UNRELEASED_TARGET, OLD, '7.0.3_bbbbbbb-unreleased');
		const report = await reconcilePublicationApis(
			{ apply: true, actor: 'dedalo_user:-1', allowUnreleased: true },
			h.deps,
		);
		expect(report.hosts[0]?.v2).toMatchObject({ result: 'failed', error: 'bundle_refused:drift' });
		expect(h.calls.install).toEqual([]);
	});

	test('a verified target is pushed by any apply, as before (allowUnreleased is not needed)', async () => {
		const verified = '7.0.3_a1b2c3d';
		const h = harness({ releaseId: verified, refused: null, kind: 'verified' }, OLD, verified);
		const report = await reconcilePublicationApis(
			{ apply: true, actor: CONFIRM_HOOK_ACTOR },
			h.deps,
		);
		expect(report).toMatchObject({ release: verified, kind: 'verified', refused: null });
		expect(h.calls.install.length).toBe(2);
	});
});

describe('what the panel and the push say', () => {
	const host = (current: string | null) => ({
		name: 'www',
		reachable: true,
		apis: { v1: { current }, v2: { current } },
		served: ['v1', 'v2'] as ApiName[],
	});

	test('BEFORE any round the panel already says the kind — from the install stamp, nothing hashed', () => {
		expect(engineReleaseKind(null)).toBe('unreleased');
		expect(engineReleaseKind('a'.repeat(64))).toBe('verified');
		const panel = apiLockstepPanel(null, [host(null)], {}, engineReleaseKind(null));
		expect(panel).toMatchObject({
			release_kind: 'unreleased',
			engine_release: null,
			checked_at: null,
		});
		expect(apiLockstepPanel(null, [], {}, 'verified').release_kind).toBe('verified');
	});

	test("a host holding the marked id is in step with it, and its row says the id's kind", () => {
		const panel = apiLockstepPanel(
			{ target: UNRELEASED_TARGET, at: NOW },
			[host(MARKED)],
			{},
			'verified',
		);
		expect(panel.release_kind).toBe('unreleased');
		expect(panel.rows.map((row) => [row.state, row.engine_kind, row.host_kind])).toEqual([
			['ok', 'unreleased', 'unreleased'],
			['ok', 'unreleased', 'unreleased'],
		]);
		// the verified id of the SAME digest is another release: a mismatch, never "in step"
		const other = apiLockstepPanel(
			{ target: UNRELEASED_TARGET, at: NOW },
			[host('7.0.3_a1b2c3d')],
			{},
			'unreleased',
		);
		expect(other.rows.map((row) => [row.state, row.host_kind])).toEqual([
			['mismatch', 'verified'],
			['mismatch', 'verified'],
		]);
	});

	test('the push sentence says which kind was pushed, and which kind was refused', () => {
		const row = {
			name: 'www',
			v1: { action: 'install', result: 'ok' },
			v2: { action: 'install', result: 'ok' },
		} as const;
		const pushed = pushMessage(
			{ release: MARKED, kind: 'unreleased', refused: null, hosts: [row] },
			[],
		);
		expect(pushed).toStartWith(`OK. Unreleased build ${MARKED}`);
		expect(pushed).toContain('no verified release');
		expect(
			pushMessage({ release: '7.0.3_a1b2c3d', kind: 'verified', refused: null, hosts: [row] }, []),
		).toBe('OK. Verified release 7.0.3_a1b2c3d is current on 1 publication host(s).');
		const refused = pushMessage(
			{ release: null, kind: 'unreleased', refused: 'unreleased: empty_api', hosts: [] },
			[],
		);
		expect(refused).toContain('unreleased build');
		expect(refused).toContain('unreleased: empty_api');
		expect(refused).toStartWith('Error. Nothing was pushed');
	});
});

describe('this checkout, through the production deps', () => {
	test('the suite runs from a checkout (no install stamp): its target is an unreleased build of the repo tree as it stands', async () => {
		// The premise, asserted: an installed (stamped) tree would make this gate vacuous.
		expect(INSTALLED_DIGEST).toBeNull();
		expect(existsSync(join(projectRoot, INSTALL_STAMP_PATH))).toBe(false);
		const target = await defaultApiReconcileDeps().target();
		expect(target.kind).toBe('unreleased');
		expect(target.refused).toBeNull();
		const version = formatVersion(DEDALO_DATA_VERSION);
		const census = await censusUnreleasedBuild(projectRoot, version);
		if (!census.ok) throw new Error(`the repo tree's census refused: ${census.reason}`);
		expect(target.releaseId).toBe(census.releaseId);
		// the digest, re-derived from the repo's bytes with this file's own hashing
		const bytes: Record<string, Buffer> = {};
		for (const key of Object.keys(census.manifest.files))
			bytes[key] = readFileSync(join(projectRoot, key));
		expect(Object.keys(bytes).length).toBeGreaterThan(20);
		expect(digest7Of(census.releaseId)).toBe(digestOfBytes(bytes).slice(0, 7));
		expect(census.releaseId).toBe(`${version}_${digestOfBytes(bytes).slice(0, 7)}-unreleased`);
	});
});
