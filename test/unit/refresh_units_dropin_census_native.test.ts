/**
 * RCX-242 — THE `--refresh-units` VERB RE-RENDERS EVERY DROP-IN AN INSTALL WRITES.
 *
 * The verb (units_refresh.ts refreshWrites) is how a release's new unit lines
 * reach an installed instance. A drop-in the install writes OUTSIDE that set is
 * frozen at its first render while the verb re-stages the scripts it runs: the
 * local-CA renewal drop-in (host_tls) kept an old generator argv against the new
 * dedalo-tls-rotate.sh, and the leaf expired silently.
 *
 * Census, by outcome: for every production variant (letsencrypt / files /
 * local_ca × every OS row × nginx|apache), every write the install's Review
 * lists into a systemd drop-in dir (`/etc/systemd/system/<unit>.d/`) is in the
 * verb's write set WITH THE SAME BYTES. A future step that writes a drop-in the
 * verb does not render reds here.
 *
 * And by the DOOR (W8b #12): the census above proves the verb's write SET; the
 * second describe proves the verb WRITES it. A local_ca instance is installed
 * on a scratch host, its renewal drop-in is hand-edited, and refreshUnitsVerb
 * runs from a verified stage (the fake-fs deps of refresh_units_verb_native):
 * the drop-in must be back at the install's bytes (= tlsRenewWrite) and listed
 * in the report's dropins. A verb that writes from another list (the RCX-242
 * bug: dropinWrites alone) leaves the edit and reds here.
 */

import { afterAll, describe, expect, test } from 'bun:test';
import {
	cpSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { WriteCommand } from '../../src/core/install/host/contract.ts';
import { hostFs } from '../../src/core/install/host/fs.ts';
import { hostTable } from '../../src/core/install/host/host_table.ts';
import { backendRefreshWrites } from '../../src/core/install/host/production/backend_refresh.ts';
import { instanceRunLock } from '../../src/core/install/host/production/refresh_units_cli.ts';
import {
	refreshUnitsVerb,
	VERIFIED_STAGE_ROOT,
} from '../../src/core/install/host/production/refresh_units_verb.ts';
import { tlsRenewWrite } from '../../src/core/install/host/production/tls.ts';
import { refreshWrites } from '../../src/core/install/host/production/units_refresh.ts';
import { SYSTEMD_DIR } from '../../src/core/install/host/systemd/render.ts';
import type { HostStepId } from '../../src/core/install/install_plan.ts';
import { BUILD_INFO_PATH } from '../../src/core/update/release_identity.ts';
import {
	BUN_PIN,
	freshRequest,
	HOST_VARIANTS,
	INSTANCE,
	LOCAL_CA_VARIANTS,
	productionPlan,
	productionPlanCtx,
	runHost,
	SCRATCH_DIR,
	variantName,
} from '../helpers/install_host_scratch.ts';
import { plantRuntime, readRecordOver, sceneHost } from '../helpers/refresh_units_scene.ts';

/** A path inside a unit's drop-in dir. */
function isDropinFile(path: string): boolean {
	return path.startsWith(`${SYSTEMD_DIR}/`) && /\.(service|timer)\.d\//.test(path);
}

describe('RCX-242: every drop-in the install writes is re-rendered by --refresh-units', () => {
	for (const variant of [...HOST_VARIANTS, ...LOCAL_CA_VARIANTS]) {
		test(variantName(variant), () => {
			const ctx = productionPlanCtx(variant);
			const table = hostTable(() => ({ ...ctx, bunPin: BUN_PIN }));
			const installed = (ctx.plan.steps as HostStepId[])
				.flatMap((step) => table[step].commands(ctx))
				.filter((c): c is WriteCommand => c.kind === 'write' && isDropinFile(c.path));
			// the verb's two lists: the units' drop-ins, and an Apache instance's own backend (E4)
			const refreshed = new Map(
				[...refreshWrites(ctx), ...backendRefreshWrites(ctx)].map((w) => [w.path, w.content]),
			);
			// non-vacuous: the install writes drop-ins, and on local_ca the renewal one
			expect(installed.length).toBeGreaterThan(0);
			if (variant.tls === 'local_ca') {
				expect(installed.map((w) => w.path)).toContain(
					`${SYSTEMD_DIR}/dedalo-tls-renew@${ctx.paths.instance}.service.d/10-dedalo-install.conf`,
				);
			}
			for (const write of installed) {
				expect(refreshed.has(write.path), `${write.path} not re-rendered by the verb`).toBe(true);
				expect(refreshed.get(write.path), write.path).toBe(write.content);
			}
		});
	}
});

// realpath: macOS's tmpdir is under a symlink (/var → /private/var), which the verb refuses
const base = realpathSync(mkdtempSync(join(tmpdir(), 'dedalo_refresh_units_tlsrenew_')));
afterAll(() => rmSync(base, { recursive: true, force: true }));

const STAGE_SHA = 'e'.repeat(64);
const STAMP = `${'c'.repeat(40)} 2026-11-28T00:00:00+00:00 v7.0.0-beta.9\n`;

function stampTree(tree: string): void {
	mkdirSync(dirname(join(tree, BUILD_INFO_PATH)), { recursive: true });
	writeFileSync(join(tree, BUILD_INFO_PATH), STAMP);
}

describe('RCX-242 (W8b #12): the verb WRITES the local-CA renewal drop-in back', () => {
	const variant = LOCAL_CA_VARIANTS[0];
	if (variant === undefined) throw new Error('no local_ca variant: the scratch host table changed');

	test(`${variantName(variant)}: a hand-edited dedalo-tls-renew@<i> drop-in is re-rendered by refreshUnitsVerb`, async () => {
		const host = sceneHost(base, variant);
		const done = await runHost(host, freshRequest(productionPlan(variant).planFile));
		expect(done.outcome.result).toBe('complete');
		plantRuntime(host);
		// the verified stage: a copy of the source, both trees stamped with one build
		const stage = join(host.root, VERIFIED_STAGE_ROOT, STAGE_SHA, 'tree', 'dedalo');
		mkdirSync(dirname(stage), { recursive: true });
		cpSync(host.source, stage, { recursive: true });
		stampTree(stage);
		stampTree(join(host.root, `/home/ded_${INSTANCE}/dedalo`));

		const dropin = tlsRenewWrite(productionPlanCtx(variant, stage));
		const onDisk = join(host.root, dropin.path);
		// anti-vacuity: the install wrote it, with the derivation's bytes
		const installed = readFileSync(onDisk, 'utf8');
		expect(installed).toBe(dropin.content);
		const tampered = `${installed}# an earlier release's generator argv\n`;
		writeFileSync(onDisk, tampered);

		const calls: string[][] = [];
		const report = refreshUnitsVerb(INSTANCE, {
			fs: hostFs(host.root, join(host.root, SCRATCH_DIR, 'owners.json')),
			readRecord: readRecordOver(host),
			systemctl: (argv) => void calls.push([...argv]),
			source: stage,
			stageRoot: join(host.root, VERIFIED_STAGE_ROOT),
			stageUid: process.getuid?.() ?? 0,
			lockRun: instanceRunLock(host.root, { note: () => undefined, warn: () => undefined }),
			runRoot: (argv) => {
				calls.push(['<root>', ...argv]);
				return { exitCode: 0, output: '' };
			},
		});
		expect(readFileSync(onDisk, 'utf8'), 'the verb left the edited renewal drop-in').toBe(
			dropin.content,
		);
		expect(report.dropins).toContain(dropin.path);
		expect(calls).toContainEqual(['daemon-reload']);
	});
});
