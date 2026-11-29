/**
 * THE UNRELEASED BUILD (owner decision 2026-11-29;
 * WC-2026-11-29-publication-api-unreleased-build) — what a work system with NO verified
 * release pushes to its publication hosts: the Publication API tree it runs from, named by a
 * digest of exactly the files it bundles, and marked as what it is.
 *
 * WHEN. Only when the running process has no install digest (a git checkout, or an install
 * older than the stamp) AND the tree on disk has no install stamp either. A stamped tree under
 * an unstamped process is an update waiting for its restart: it is refused (`digest_mismatch`),
 * never shipped as "unreleased". A work system WITH a digest never comes here — its drifted,
 * manifest-less or mismatched tree stays refused (api_bundles.ts), so "unreleased" is never a
 * fallback for a verified release that failed its checks.
 *
 * THE DIGEST is computed here, from the bytes, and from nothing else:
 *
 *   sha256( DOMAIN "\n"  then, per file in path order:  <tree path> NUL <sha256 of its bytes> "\n" )
 *
 * over the census of `publication/server_api/**` — the manifest writer's own walk and tolerance
 * rule (publication_manifest.ts censusPublicationTree), so the file set is the one a release
 * manifests: no `.env`, no `server_config_api.php`, no `node_modules`. The census is then the
 * build's in-memory manifest: the packer re-hashes every file it reads against it
 * (api_bundles.ts readVerifiedSource), so a file edited between the census and the read is a
 * `drift` refusal naming it — never bytes shipped under a digest that does not cover them.
 * ONE id names the whole API tree (v1 and v2), as a verified id names a whole archive.
 *
 * NO GIT. An unreleased build is defined by the bytes on disk, not by a commit: uncommitted
 * changes are part of the tree the work system runs, they change the digest, and they ship
 * under it. There is no "clean" reference to compare against without a verified release, and
 * a runtime `git` dependency would make the answer depend on a tool production hosts lack.
 *
 * HONEST LIMITS. (1) v2's node_modules are built engine-side from the censused `bun.lock`,
 * whose every package must carry a registry integrity hash (assertRegistryLockfile): they are
 * covered through the lockfile, not hashed into the digest. (2) File modes are not in the
 * digest (the verified manifest does not cover them either). (3) Whoever can write the code
 * tree owns the engine: the digest proves WHAT was built, not that it was reviewed — which is
 * exactly what the mark says.
 */

import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { INSTALL_STAMP_PATH, parseInstallStamp } from '../update/install_stamp.ts';
import {
	censusPublicationTree,
	PUBLICATION_API_ROOT,
	type PublicationManifest,
} from '../update/publication_manifest.ts';
import { UNRELEASED_RELEASE_ID, UNRELEASED_SUFFIX } from './release_id.ts';

/** Domain separation: this digest can never be read as an archive sha256 of the same bytes. */
export const UNRELEASED_DIGEST_DOMAIN = 'dedalo-publication-api-unreleased-build/1';

export type UnreleasedRefusal =
	| 'digest_mismatch'
	| 'not_regular_file'
	| 'empty_api'
	| 'bad_version';

export type UnreleasedBuild =
	| { ok: true; releaseId: string; manifest: PublicationManifest }
	| { ok: false; reason: UnreleasedRefusal; paths: string[] };

/**
 * The census digest (see the header). `files`: tree path → sha256 of the file's bytes. `domain`
 * separates what is being named: the API tree (the default) or the kit's source (kit_build.ts).
 */
export function unreleasedDigest(
	files: Readonly<Record<string, string>>,
	domain: string = UNRELEASED_DIGEST_DOMAIN,
): string {
	const hash = createHash('sha256').update(`${domain}\n`);
	for (const key of Object.keys(files).sort()) hash.update(`${key}\u0000${files[key]}\n`);
	return hash.digest('hex');
}

/** `<version>_<digest7>-unreleased`, or null when it would not be one (a malformed version). */
export function unreleasedReleaseId(version: string, digest: string): string | null {
	const id = `${version}_${digest.slice(0, 7)}${UNRELEASED_SUFFIX}`;
	return UNRELEASED_RELEASE_ID.test(id) ? id : null;
}

/** Does the tree on disk carry a valid install stamp (a release landed under this process)? */
export async function treeIsStamped(treeRoot: string): Promise<boolean> {
	try {
		return parseInstallStamp(await readFile(join(treeRoot, INSTALL_STAMP_PATH), 'utf8')) !== null;
	} catch {
		return false;
	}
}

function refused(reason: UnreleasedRefusal, paths: string[] = []): UnreleasedBuild {
	return { ok: false, reason, paths };
}

/**
 * The unreleased build of `treeRoot` as it stands now: its census, the digest of that census
 * and the marked id — or why this tree may not be built unreleased. Hashes the whole API tree:
 * never called on a panel load (api_reconcile.ts remembers the round's verdict).
 */
export async function censusUnreleasedBuild(
	treeRoot: string,
	version: string,
): Promise<UnreleasedBuild> {
	if (await treeIsStamped(treeRoot)) return refused('digest_mismatch');
	const census = await censusPublicationTree(treeRoot, PUBLICATION_API_ROOT);
	if (census.irregular.length > 0) return refused('not_regular_file', census.irregular);
	if (Object.keys(census.files).length === 0) return refused('empty_api', [PUBLICATION_API_ROOT]);
	const digest = unreleasedDigest(census.files);
	const releaseId = unreleasedReleaseId(version, digest);
	if (releaseId === null) return refused('bad_version');
	return { ok: true, releaseId, manifest: { version: 1, digest, files: census.files } };
}
