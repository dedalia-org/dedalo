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
 */

import { describe, expect, test } from 'bun:test';
import type { WriteCommand } from '../../src/core/install/host/contract.ts';
import { hostTable } from '../../src/core/install/host/host_table.ts';
import { refreshWrites } from '../../src/core/install/host/production/units_refresh.ts';
import { SYSTEMD_DIR } from '../../src/core/install/host/systemd/render.ts';
import type { HostStepId } from '../../src/core/install/install_plan.ts';
import {
	BUN_PIN,
	HOST_VARIANTS,
	LOCAL_CA_VARIANTS,
	productionPlanCtx,
	variantName,
} from '../helpers/install_host_scratch.ts';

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
			const refreshed = new Map(refreshWrites(ctx).map((w) => [w.path, w.content]));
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
