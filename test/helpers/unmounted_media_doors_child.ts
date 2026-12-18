/**
 * THE REAL MEDIA WRITE DOORS over the CONFIGURED media root — the child of
 * test/unit/media_tree_provision_native.test.ts "no door writes on an unmounted root".
 *
 * A child because `config.media.rootPath` is frozen at the first config import, and the
 * judge (src/core/media/mounted_tree.ts) reads exactly that root: the parent starts this
 * process with DEDALO_TEST_MEDIA_ROOT naming its own marked scratch root, never the suite's.
 * Each door is called once; the answer is `{ <door>: 'wrote' | <error code> }` as the last
 * stdout line. The parent compares the tree before and after.
 * `public_tier_scan` only reads: its refusal is that an absent store is no evidence of drift.
 */

import { join } from 'node:path';
import { config } from '../../src/config/config.ts';
import { mediaTypeOf } from '../../src/core/concepts/media.ts';
import { isDedaloError } from '../../src/core/errors/index.ts';
import { mkdirDurably } from '../../src/core/files/durable.ts';
import { writeAtomically } from '../../src/core/media/atomic.ts';
import { prepareAddFile } from '../../src/core/media/ingest/add_file.ts';
import { claimKeyedWebImage, receiveUpload } from '../../src/core/media/ingest/upload.ts';
import type { MediaIdentity } from '../../src/core/media/path.ts';
import { writeSvgEnvelope } from '../../src/core/media/svg_overlay.ts';
import { requireTestMediaRoot } from '../../src/core/media/test_media_root.ts';
import { scanPublicTier } from '../../src/diffusion/targets/mariadb/public_tier_reconcile.ts';
import {
	applyTableState,
	rebuildMediaIndexStore,
	reconcileMediaIndex,
} from '../../src/diffusion/targets/mediastore/media_index.ts';
import { formatTargetDir } from '../../src/diffusion/writers/files.ts';
import { tool as csvTool } from '../../tools/tool_import_dedalo_csv/server/index.ts';

const root = config.media.rootPath as string;
const identity: MediaIdentity = {
	componentTipo: 'test99',
	sectionTipo: 'test3',
	sectionId: 1,
	lang: null,
};
const pathOpts = { initialMediaPath: '', maxItemsFolder: null, additionalPathOverride: null };
const chunk = {
	keyDir: 'fresh',
	fileName: 'a.jpg',
	chunked: true,
	chunkIndex: 0,
	totalChunks: 2,
	blob: new Uint8Array([1, 2, 3]),
	uploadId: null,
	csrfToken: null,
};

/** Every door once. Refuses, before any of them is called, a root that is not a marked test root. */
async function driveDoors(): Promise<Record<string, string>> {
	requireTestMediaRoot(root, 'unmounted_media_doors_child');
	const spec = mediaTypeOf('component_image');
	if (spec === null) throw new Error('component_image has no media spec');
	const doors: Record<string, () => unknown> = {
		upload: () => receiveUpload(chunk, 1),
		// the next part of a transfer whose scratch directory already stands (the parent plants
		// it): no directory is created, so only the door's own question can refuse it
		upload_standing: () =>
			receiveUpload({ ...chunk, keyDir: 'staged', uploadId: 'standing1', chunkIndex: 1 }, 1),
		ingest: () =>
			prepareAddFile({
				spec,
				identity,
				pathOpts,
				userId: 1,
				keyDir: 'staged',
				tmpName: 'a.jpg',
				extension: 'jpg',
			}),
		web_image: () =>
			claimKeyedWebImage(process.env.DOORS_WEB_SOURCE as string, 'a.jpg', {
				sectionTipo: 'test3',
				sectionId: 1,
			}),
		derivative: () =>
			writeAtomically(join(root, 'image/thumb/0/x.jpg'), async (temp) => {
				await Bun.write(temp, 'x');
			}),
		envelope: () =>
			writeSvgEnvelope(spec, identity, pathOpts, '<svg xmlns="http://www.w3.org/2000/svg"/>'),
		csv_import: () =>
			csvTool.apiActions?.get_csv_files?.handler({ userId: 1, options: {} } as never),
		publish_marker: () => applyTableState('doors_db', 'doors_table', 'test3', [1], []),
		marker_reconcile: () => reconcileMediaIndex(),
		marker_rebuild: () => rebuildMediaIndexStore([]),
		// the writers' own pair: the target directory, then the durable mkdir
		published_files: () => mkdirDurably(formatTargetDir('rdf', 'doors_service')),
		// LAST: the files published on a volume of their own, so the marker store is what it judges
		public_tier_scan: () => {
			process.env.DEDALO_DIFFUSION_FILES_ROOT = process.env.DOORS_FILES_VOLUME;
			return scanPublicTier(['doors_no_section']);
		},
	};

	const answers: Record<string, string> = {};
	for (const [door, call] of Object.entries(doors)) {
		try {
			await call();
			answers[door] = 'wrote';
		} catch (error) {
			answers[door] = isDedaloError(error) ? error.code : `untyped: ${String(error)}`;
		}
	}
	return answers;
}

console.log(JSON.stringify(await driveDoors()));
process.exit(0);
