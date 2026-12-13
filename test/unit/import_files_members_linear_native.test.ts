/**
 * Gate RCY-054 sibling (delta re-audit 2026-12, review of lane C10):
 * tool_import_files' static membership check is linear in the client's
 * ddo_map.
 *
 * The class: an accumulator that rebuilds a growing array per entry
 * (`grouped.set(section, [...(grouped.get(section) ?? []), tipo])`) — Θ(n²)
 * copies over a list the CLIENT sends (`tool_config.ddo_map`, no length bound
 * at this door): 100k entries (a 3.8 MB body) held the event loop ~9.4 s
 * before any file was read. `bySection` now keeps one Set per section.
 *
 *  L. assertImportFilesMembers over n `input_component` entries naming one
 *     member tipo of test3 scales linearly (N vs 4N, interleaved, min of 5 —
 *     the assertLinear discipline, inline because the door is async).
 *  C. control: the n entries still pass (members), and a foreign tipo among
 *     them is still refused with the membership sentence, named once.
 *
 * Reads only (ontology + section members) on the marked suite database; no
 * record, no file is written.
 */

import { beforeAll, describe, expect, test } from 'bun:test';
import { isDedaloError } from '../../src/core/errors/index.ts';
import type { Principal } from '../../src/core/security/permissions.ts';
import { assertTestDatabase } from '../../src/core/test_data/test_database_marker.ts';
import {
	assertImportFilesMembers,
	type ImportFilesMemberRequest,
} from '../../tools/tool_import_files/server/import_files_members.ts';
import { DB_READY } from '../helpers/db_ready.ts';
import { LINEAR_RATIO_CEILING } from '../helpers/linear_timing.ts';

const SECTION = 'test3';
const MEMBER = 'test162'; // component_input_text, a member of test3
const FOREIGN = 'test3'; // the section node itself: never a component of test3
const ROOT: Principal = { userId: -1, isGlobalAdmin: true, isDeveloper: true };

/** A default-mode request whose ddo_map writes `n` input_component entries into test3. */
function request(n: number, extra: readonly string[] = []): ImportFilesMemberRequest {
	const entries = Array.from({ length: n }, () => ({
		role: 'input_component',
		tipo: MEMBER,
		section_tipo: SECTION,
	}));
	for (const tipo of extra) entries.push({ role: 'input_component', tipo, section_tipo: SECTION });
	return {
		sectionTipo: SECTION,
		componentTipo: 'test80',
		ddoMap: entries,
		importMode: 'default',
		nameMode: 'named',
	};
}

async function timedMs(input: ImportFilesMemberRequest): Promise<number> {
	const started = performance.now();
	await assertImportFilesMembers(input, ROOT);
	return performance.now() - started;
}

/** The interleaved N / 4N minimum-of-5 measure, N doubled until the small run is measurable. */
async function measure(startN: number, maxN: number) {
	for (let n = startN; ; n *= 2) {
		const [small, large] = [request(n), request(4 * n)];
		let smallMs = Number.POSITIVE_INFINITY;
		let largeMs = Number.POSITIVE_INFINITY;
		for (let repeat = 0; repeat < 5; repeat += 1) {
			smallMs = Math.min(smallMs, await timedMs(small));
			largeMs = Math.min(largeMs, await timedMs(large));
		}
		if (smallMs >= 4 || 8 * n > maxN) return { n, smallMs, largeMs };
	}
}

describe.skipIf(!DB_READY)('tool_import_files membership check is linear in the ddo_map', () => {
	beforeAll(async () => {
		await assertTestDatabase('import_files_members_linear_native');
		await assertImportFilesMembers(request(1), ROOT); // warm the member cache
	});

	test('L: n entries vs 4n entries scale linearly', async () => {
		let result = await measure(2_000, 256_000);
		// one re-measure before a red (a stall hits one pair, a quadratic every pair)
		if (result.largeMs / Math.max(result.smallMs, 0.001) >= LINEAR_RATIO_CEILING) {
			result = await measure(result.n, result.n * 4);
		}
		const ratio = result.largeMs / Math.max(result.smallMs, 0.001);
		const line = `N=${result.n} ${result.smallMs.toFixed(1)} ms → 4N ${result.largeMs.toFixed(1)} ms (×${ratio.toFixed(1)})`;
		expect(ratio, line).toBeLessThan(LINEAR_RATIO_CEILING);
	}, 120_000);

	test('C: members pass; a foreign tipo among them is refused, named once', async () => {
		await assertImportFilesMembers(request(500), ROOT);
		let refused: unknown = null;
		try {
			await assertImportFilesMembers(request(500, [FOREIGN, FOREIGN]), ROOT);
		} catch (error) {
			refused = error;
		}
		expect(isDedaloError(refused) && refused.code).toBe('request.invalid_data');
		const message = refused instanceof Error ? refused.message : '';
		expect(message.split(`'${FOREIGN}' is not a component`).length - 1).toBe(1);
	});
});
