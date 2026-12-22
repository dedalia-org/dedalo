/**
 * Permanent regression gate for Dédalo v7.0.0 Security Audit Wave 1:
 *   - SEC7-001 / SEC7-004 / SEC7-010: retractions (removeOrLedgerDebt) MUST run
 *     strictly before writeRows / writeGraphs in runPublicationJob, AND
 *     replayTargetLedgers must report replay failure back to the runner.
 *   - SEC7-051: runPublicationJob, requeueTerminalJob, and
 *     diffusion_server_control must re-verify live owner section grant,
 *     active status, and global-admin status for skip_publication_state_check.
 */

import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { replayTargetLedgers } from '../../src/diffusion/runner.ts';

const REPO_ROOT = join(import.meta.dir, '../..');

describe('SEC7 Wave 1 — diffusion publishing & retraction integrity', () => {
	test('SEC7-001/004/010: removeOrLedgerDebt executes strictly before writeRows and writeGraphs', () => {
		const src = readFileSync(join(REPO_ROOT, 'src/diffusion/runner.ts'), 'utf8');
		const removeIdx = src.indexOf('await removeOrLedgerDebt(session, batch.section, unpublishIds');
		const writeRowsIdx = src.indexOf('session.writeRows(batch.section, rows)');
		const writeGraphsIdx = src.indexOf('session.writeGraphs(batch.section, documents)');
		expect(removeIdx).toBeGreaterThan(0);
		expect(writeRowsIdx).toBeGreaterThan(removeIdx);
		expect(writeGraphsIdx).toBeGreaterThan(removeIdx);

		// Disjointness filter ensures unpublishIds are stripped from rows and documents.
		expect(src).toContain('const unpublishSet = new Set(unpublishIds.map(String));');
		expect(src).toContain('!unpublishSet.has(String(row.sectionId))');
		expect(src).toContain('!unpublishSet.has(String(document.sectionId))');
	});

	test('SEC7-001: replayTargetLedgers surfaces non-acquired fence and thrown replay errors', async () => {
		const ledger = {
			kind: 'removal' as const,
			sectionTipo: 'zzsec7',
			elementTipo: 'zzsec7e',
			userId: -1,
			confirmed: [],
			pending: [1],
		};
		const busy = await replayTargetLedgers(
			[ledger],
			async () => ({ acquired: false }),
			async () => new Set(),
		);
		expect(busy.replayed).toBe(false);
		if (!busy.replayed) expect(busy.error).toContain('NOT replayed');

		const failed = await replayTargetLedgers(
			[ledger],
			async () => {
				throw new Error('pg down');
			},
			async () => new Set(),
		);
		expect(failed.replayed).toBe(false);
		if (!failed.replayed) expect(failed.error).toContain('replay failed');

		const empty = await replayTargetLedgers(
			[],
			async () => ({ acquired: false }),
			async () => new Set(),
		);
		expect(empty.replayed).toBe(true);
	});

	test('SEC7-051: runner, requeueTerminalJob, and diffusion_server_control re-verify live owner + skip_publication_state_check', () => {
		const runner = readFileSync(join(REPO_ROOT, 'src/diffusion/runner.ts'), 'utf8');
		expect(runner).toContain("resolveLivePrincipal(ownerId, 'diffusion.runner')");
		expect(runner).toContain('primaryGrant < 1');
		expect(runner).toContain(
			'options.skip_publication_state_check === true && !ownerPrincipal.isGlobalAdmin',
		);

		const queue = readFileSync(join(REPO_ROOT, 'src/diffusion/jobs/queue.ts'), 'utf8');
		expect(queue).toContain('if (target.skip_check === true)');
		expect(queue).toContain("resolveLivePrincipal(target.owner_user_id, 'diffusion.requeue')");
		expect(queue).toContain('!owner.isGlobalAdmin');

		const widget = readFileSync(
			join(REPO_ROOT, 'src/core/area_maintenance/widgets/diffusion_server_control.ts'),
			'utf8',
		);
		expect(widget).toContain('is_admin: currentPrincipal()?.isGlobalAdmin === true');
		expect(widget).toContain('if (opts?.skip_publication_state_check === true)');
		expect(widget).toContain('currentPrincipal()?.isGlobalAdmin !== true');
	});
});
