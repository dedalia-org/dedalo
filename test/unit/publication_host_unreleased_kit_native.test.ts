/**
 * publication_host_unreleased_kit_native — the KIT of an unreleased build
 * (src/core/publication_host/kit_build.ts; WC-2026-11-29-publication-api-unreleased-build,
 * addendum: the kit follows the API bundles).
 *
 * A work system with no verified release builds the publication-host kit from its OWN tree.
 * Pinned, by outcome, on a scratch CHECKOUT (the tracked kit source of this repo, no install
 * stamp, no manifest):
 *  - the kit is named by a MARKED id whose digest7 is re-derived HERE, with this file's own
 *    hashing, from the source files the kit actually carries (the agent's own reader extracts
 *    them); test material and node_modules are not in it;
 *  - the MARK is in the kit: a top-level UNRELEASED_BUILD file holding the id, listed in the
 *    MANIFEST with its sha256 — and install.sh (the kit's verifier) names the same file; a
 *    verified kit carries none;
 *  - THE CALLER RULE: without `allowUnreleased` (anything but root's build_kit) the build is
 *    refused before anything is created; the panel's own deps allow it;
 *  - one edited source byte is another kit id; a file edited DURING the build is `drift`,
 *    named, no kit left; a stamped tree under a digest-less process is refused;
 *  - the cache: this state's kit is found again, an earlier state's is not; removing the draft
 *    removes its kits of every unreleased build;
 *  - the panel sentence says the kind; the agent check of a host on a marked id is a WARN
 *    naming "unreleased build <id>".
 *
 * Hermetic: scratch trees and backup roots under the OS temp dir; the production install is a
 * stand-in (this checkout's zod), the draft judge is the real one (a child Bun).
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import {
	appendFileSync,
	cpSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	statSync,
	writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { extractBundle } from '../../publication/host_agent/src/releases/ustar.ts';
import {
	KIT_REASON_SENTENCES,
	kitReleaseLabel,
	rootKitBuild,
} from '../../src/core/area_maintenance/widgets/publication_host_setup.ts';
import { API_BUILD_DIR } from '../../src/core/publication_host/api_bundles.ts';
import type { PanelDraft } from '../../src/core/publication_host/drafts.ts';
import { AGENT_REL, KIT_UNRELEASED_NAME } from '../../src/core/publication_host/kit.ts';
import {
	buildPanelKit,
	cachedPanelKit,
	KIT_UNRELEASED_DIGEST_DOMAIN,
	KitBuildError,
	type KitBuildSeams,
	removePanelKit,
} from '../../src/core/publication_host/kit_build.ts';
import { releaseKindOfId } from '../../src/core/publication_host/release_id.ts';
import { INSTALL_STAMP_PATH } from '../../src/core/update/install_stamp.ts';
import { writePublicationManifest } from '../../src/core/update/publication_manifest.ts';
import { answeredWithoutWaiting } from '../helpers/fifo_read.ts';

const REPO = resolve(import.meta.dir, '../..');
const scratch = mkdtempSync(join(realpathSync(tmpdir()), 'dd_pubhost_unrel_kit_'));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const OUTSIDE_AGENT = [
	'.bun-version',
	'.bun-sha256',
	'publication/server_api/v2/.env.example',
	'publication/server_api/v1/config_api/sample.server_config_api.php',
];

function draft(over: Partial<PanelDraft> = {}): PanelDraft {
	return {
		instance: 'museum_org',
		layout: 'home',
		apis: 'v2_only',
		listen: { kind: 'tls', host: '127.0.0.1', port: 8471 },
		agent_user: 'museum_org_agent',
		web: { server: 'apache' },
		site: { domain: 'museum.org' },
		media: { mode: 'copy', root: '/srv/dedalo_pub/museum_org' },
		v2: { unit: 'dedalo-publication-api-v2-museum_org', user: 'museum_org_v2' },
		...over,
	};
}

/** A CHECKOUT: the tracked kit source of this repo — no install stamp, no manifest. */
function checkout(): string {
	const root = mkdtempSync(join(scratch, 'tree_'));
	const listed = Bun.spawnSync(['git', 'ls-files', '-z', '--', AGENT_REL, ...OUTSIDE_AGENT], {
		cwd: REPO,
	});
	for (const rel of listed.stdout.toString().split('\0').filter(Boolean)) {
		if (!existsSync(join(REPO, rel))) continue;
		mkdirSync(dirname(join(root, rel)), { recursive: true });
		cpSync(join(REPO, rel), join(root, rel));
	}
	return root;
}

const fakeInstall =
	(extra?: () => void) =>
	async (agentDir: string): Promise<void> => {
		cpSync(join(REPO, 'node_modules/zod'), join(agentDir, 'node_modules/zod'), { recursive: true });
		extra?.();
	};

function seams(treeRoot: string, over: KitBuildSeams = {}): KitBuildSeams {
	return {
		treeRoot,
		backupRoot: mkdtempSync(join(scratch, 'backup_')),
		digest: null,
		version: '7.0.0',
		installDeps: fakeInstall(),
		...over,
	};
}

const ROOT_BUILD = { allowUnreleased: true } as const;

async function unpack(file: string): Promise<string> {
	const dest = mkdtempSync(join(scratch, 'kit_'));
	await extractBundle(
		Bun.file(file).stream(),
		dest,
		{ maxBytes: 1 << 28, maxEntries: 50_000, maxPathLength: 1024 },
		[],
	);
	return dest;
}

async function refusal(pending: Promise<unknown>): Promise<KitBuildError> {
	try {
		await pending;
	} catch (error) {
		expect(error).toBeInstanceOf(KitBuildError);
		return error as KitBuildError;
	}
	throw new Error('expected a KitBuildError; the kit was built');
}

const sha = (bytes: Uint8Array | string): string =>
	createHash('sha256').update(bytes).digest('hex');

/** THIS FILE'S OWN spelling of the kit census digest, over the SOURCE files a kit carries. */
function digestOfKitSource(kitDir: string): string {
	const source = join(kitDir, 'source');
	const keys = (readdirSync(source, { recursive: true }) as string[])
		.filter((rel) => statSync(join(source, rel)).isFile())
		.filter((rel) => !rel.startsWith(`${AGENT_REL}/node_modules/`))
		.sort();
	const hash = createHash('sha256').update(`${KIT_UNRELEASED_DIGEST_DOMAIN}\n`);
	for (const key of keys) hash.update(`${key}\u0000${sha(readFileSync(join(source, key)))}\n`);
	return hash.digest('hex');
}

describe('the kit of an unreleased build', () => {
	let tree: string;
	beforeAll(() => {
		tree = checkout();
	});

	test('a checkout builds a kit named by a MARKED id whose digest is the kit source it carries; the mark is in the kit and in its MANIFEST', async () => {
		const s = seams(tree);
		const kit = await buildPanelKit('museum_org', draft(), s, ROOT_BUILD);
		expect(kit.kind).toBe('unreleased');
		expect(kit.release).toMatch(/^7\.0\.0_[0-9a-f]{7}-unreleased$/);
		expect(releaseKindOfId(kit.release)).toBe('unreleased');
		const dest = await unpack(kit.file);
		// the digest covers exactly the source the kit ships (no tests, no node_modules)
		expect(kit.release).toBe(`7.0.0_${digestOfKitSource(dest).slice(0, 7)}-unreleased`);
		expect(existsSync(join(dest, 'source', AGENT_REL, 'src/provision/layout.ts'))).toBe(true);
		expect(existsSync(join(dest, 'source', AGENT_REL, 'tests'))).toBe(false);
		expect(existsSync(join(dest, 'source', AGENT_REL, 'node_modules/zod/package.json'))).toBe(true);
		// the mark: the file, and its line in the MANIFEST
		const mark = readFileSync(join(dest, KIT_UNRELEASED_NAME), 'utf8');
		expect(mark).toBe(`${kit.release}\n`);
		const manifest = readFileSync(join(dest, 'MANIFEST'), 'utf8');
		expect(manifest.split('\n')).toContain(`${sha(mark)}  ${KIT_UNRELEASED_NAME}`);
		// the kit's own verifier names the same file and prints it
		const installSh = readFileSync(join(dest, 'install.sh'), 'utf8');
		expect(installSh).toContain(`KIT_UNRELEASED_NAME=${KIT_UNRELEASED_NAME}\n`);
		expect(installSh).toContain('kit_unreleased_notice "$STAGE/kit" "$KIT"');
		expect(statSync(kit.file).mode & 0o777).toBe(0o600);
	});

	test('a draft that serves v1 ships the v1 sample, and its id covers it: the digest is what THIS kit carries', async () => {
		const s = seams(tree);
		const v2 = await buildPanelKit('museum_org', draft(), s, ROOT_BUILD);
		const v1 = await buildPanelKit(
			'museum_v1',
			draft({ apis: 'v1_and_v2', v1: { user: 'museum_org_v1' } }),
			s,
			ROOT_BUILD,
		);
		const dest = await unpack(v1.file);
		expect(
			existsSync(
				join(dest, 'source/publication/server_api/v1/config_api/sample.server_config_api.php'),
			),
		).toBe(true);
		expect(v1.release).toBe(`7.0.0_${digestOfKitSource(dest).slice(0, 7)}-unreleased`);
		expect(v1.release).not.toBe(v2.release);
	}, 120_000);

	test('a VERIFIED kit carries no mark and its kind is verified', async () => {
		const installed = checkout();
		const digest = `b2c3d4e${'1'.repeat(57)}`;
		mkdirSync(dirname(join(installed, INSTALL_STAMP_PATH)), { recursive: true });
		writeFileSync(
			join(installed, INSTALL_STAMP_PATH),
			JSON.stringify({ digest, channel: 'master' }),
		);
		await writePublicationManifest(installed, digest);
		// no allowUnreleased: a verified release never needs it
		const kit = await buildPanelKit('museum_org', draft(), seams(installed, { digest }));
		expect(kit).toMatchObject({ release: '7.0.0_b2c3d4e', kind: 'verified' });
		const dest = await unpack(kit.file);
		expect(existsSync(join(dest, KIT_UNRELEASED_NAME))).toBe(false);
		expect(readFileSync(join(dest, 'MANIFEST'), 'utf8')).not.toContain(KIT_UNRELEASED_NAME);
		// and that stamped tree, under a process with NO digest, is refused — never built unreleased
		const stamped = await refusal(
			buildPanelKit('museum_org', draft(), seams(installed), ROOT_BUILD),
		);
		expect(stamped.reason).toBe('digest_mismatch');
	});

	// SEC7-050 / RDA-1528: the service runs with UMask=0007; a scratch its group could write let
	// another process put code in the draft judge.
	test('while it builds under umask 0007, nothing in the build tree is open to the group or to others', async () => {
		const open: string[] = [];
		let judged = 0;
		const s = seams(tree, {
			judge: async (agentDir) => {
				judged++;
				const build = join(s.backupRoot as string, API_BUILD_DIR);
				const inside = readdirSync(build, { recursive: true }) as string[];
				// the walk sees the kit's own source and the draft, or "none open" is blindness
				expect(inside.some((rel) => rel.endsWith('/src/provision/init/draft_schema.ts'))).toBe(
					true,
				);
				expect(existsSync(join(agentDir, '.kit_draft.json'))).toBe(true);
				for (const rel of ['.', ...inside]) {
					if (rel.split('/').includes('node_modules')) continue; // the installer's own modes, inside a 0700 directory
					if ((statSync(join(build, rel)).mode & 0o077) !== 0) open.push(rel);
				}
				return { instance: 'museum_org', servesV1: false };
			},
		});
		const before = process.umask(0o007);
		try {
			await buildPanelKit('museum_org', draft(), s, ROOT_BUILD);
		} finally {
			process.umask(before);
		}
		expect({ judged, open }).toEqual({ judged: 1, open: [] });
	});

	test('a FIFO in place of the kit sidecar is no cached kit, answered without waiting for a writer', async () => {
		const s = seams(tree);
		const kit = await buildPanelKit('museum_org', draft(), s, ROOT_BUILD);
		const sidecar = join(dirname(kit.file), 'museum_org.json');
		rmSync(sidecar);
		expect(Bun.spawnSync(['mkfifo', sidecar]).exitCode).toBe(0);
		expect(
			await answeredWithoutWaiting(cachedPanelKit('museum_org', draft(), s), sidecar),
		).toBeNull();
	});

	test('THE CALLER RULE: without allowUnreleased nothing is built or created', async () => {
		const s = seams(tree);
		const error = await refusal(buildPanelKit('museum_org', draft(), s));
		expect(error.reason).toBe('unreleased_not_allowed');
		expect(existsSync(join(s.backupRoot as string, API_BUILD_DIR))).toBe(false);
		expect(KIT_REASON_SENTENCES.unreleased_not_allowed).toContain('root user');
	});

	test('one edited source byte is another kit; the earlier kit is not "this" kit any more; removing the draft removes both', async () => {
		const edited = checkout();
		const s = seams(edited);
		const first = await buildPanelKit('museum_org', draft(), s, ROOT_BUILD);
		expect((await cachedPanelKit('museum_org', draft(), s))?.sha256).toBe(first.sha256);
		appendFileSync(join(edited, AGENT_REL, 'src/provision/layout.ts'), '\n// edited\n');
		expect(await cachedPanelKit('museum_org', draft(), s)).toBeNull();
		const second = await buildPanelKit('museum_org', draft(), s, ROOT_BUILD);
		expect(second.release).not.toBe(first.release);
		// test material is not kit source: editing it moves nothing
		appendFileSync(join(edited, AGENT_REL, 'tests/config.test.ts'), '\n// edited\n');
		expect((await cachedPanelKit('museum_org', draft(), s))?.release).toBe(second.release);
		expect(existsSync(first.file) && existsSync(second.file)).toBe(true);
		await removePanelKit('museum_org', s);
		expect(existsSync(first.file) || existsSync(second.file)).toBe(false);
	});

	test('a source file edited DURING the build is drift, named, and leaves no kit', async () => {
		const racing = checkout();
		const target = `${AGENT_REL}/src/provision/cli.ts`;
		const s = seams(racing, {
			installDeps: fakeInstall(() => appendFileSync(join(racing, '.bun-version'), '\n')),
		});
		const error = await refusal(buildPanelKit('museum_org', draft(), s, ROOT_BUILD));
		expect(error.reason).toBe('drift');
		expect(error.paths).toEqual(['.bun-version']);
		expect(existsSync(join(racing, target))).toBe(true);
		const kits = readdirSync(join(s.backupRoot as string, API_BUILD_DIR), { recursive: true });
		expect((kits as string[]).filter((name) => /\.tar\.gz$|kits\/.*\.json$/.test(name))).toEqual(
			[],
		);
	});
});

describe("the panel's build_kit is the caller that allows it", () => {
	test("root's Build kit builds a checkout's kit through the panel's own door; the same door without the allowance refuses", async () => {
		const tree = checkout();
		const s = seams(tree);
		// the panel's door (rootKitBuild) over the real builder, on scratch roots
		const viaPanel = rootKitBuild((name, d, _seams, options) => buildPanelKit(name, d, s, options));
		const kit = await viaPanel('museum_org', draft());
		expect(kit.kind).toBe('unreleased');
		const bare = await refusal(buildPanelKit('museum_org', draft(), seams(tree), {}));
		expect(bare.reason).toBe('unreleased_not_allowed');
	});
});

describe('what the panel says', () => {
	test('the build sentence names the kind', () => {
		expect(
			kitReleaseLabel({ release: '7.0.0_a1b2c3d-unreleased', kind: 'unreleased' }),
		).toStartWith('UNRELEASED BUILD 7.0.0_a1b2c3d-unreleased');
		expect(kitReleaseLabel({ release: '7.0.0_a1b2c3d', kind: 'verified' })).toBe(
			'release 7.0.0_a1b2c3d',
		);
	});
});
