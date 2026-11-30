/**
 * NATIVE GATE — the bin/.release downgrade floor orders two BUILDS of one
 * release identity, not only identities (W8b #10, RCX-246).
 *
 * The developer channel installs a `<v>-dev` build over the SAME identity, so
 * the identity order (compareReleaseIdentities) answers 0 for an older build of
 * the same version: the floor used to wave it through, and root re-staged the
 * older build's root-run scripts — the attack RCX-246 exists to stop. The
 * record now carries the build's commit sha and commit date; one identity with
 * two known, different commits passes only when the staged commit date is
 * STRICTLY later. Undecidable (equal dates, a record without a date) is refused
 * like a downgrade; `--allow-downgrade` overrides.
 *
 * OUTCOME through the doors the install and the verb call: `stagedProvenance`
 * reads the build stamp of a REAL stage tree (a scratch dir holding
 * build_info.txt), root's record is written with `renderProvenance` exactly as
 * scriptWrites writes it, and `assertNotDowngrade` is asked over a real bin dir
 * (hostFs on a scratch root). Scratch dirs only; removed after.
 */

import { afterAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { hostFs } from '../../src/core/install/host/fs.ts';
import {
	assertNotDowngrade,
	provenancePath,
	type ReleaseProvenance,
	readProvenance,
	readProvenanceRecord,
	renderProvenance,
} from '../../src/core/install/host/production/release_provenance.ts';
import {
	stagedProvenance,
	stagedReleaseIdentity,
} from '../../src/core/install/host/production/runtime.ts';
import { BUILD_INFO_PATH } from '../../src/core/update/release_identity.ts';

const SCRATCH = mkdtempSync(join(tmpdir(), 'dedalo_zzprov_'));
afterAll(() => rmSync(SCRATCH, { recursive: true, force: true }));

const BIN = '/opt/dedalo/instances/zzprov/bin';
const identity = stagedReleaseIdentity();

const B1 = { sha: '1'.repeat(40), date: '2026-11-01T10:00:00+01:00' };
const B2 = { sha: '2'.repeat(40), date: '2026-11-20T10:00:00+01:00' };
const B3 = { sha: '3'.repeat(40), date: '2026-11-29T10:00:00+01:00' };

let counter = 0;

/** A stage tree whose build stamp names `build` (null = an unstamped checkout). */
function stageTree(build: { sha: string; date: string } | null): string {
	const tree = join(SCRATCH, `stage_${++counter}`);
	mkdirSync(dirname(join(tree, BUILD_INFO_PATH)), { recursive: true });
	writeFileSync(
		join(tree, BUILD_INFO_PATH),
		build === null ? '$Format:%H %cI$\n' : `${build.sha} ${build.date} v${identity}\n`,
	);
	return tree;
}

/** A host root whose bin dir holds root's record `text` (null = no record). */
function hostWithRecord(text: string | null): string {
	const root = join(SCRATCH, `host_${++counter}`);
	mkdirSync(join(root, BIN), { recursive: true });
	if (text !== null) writeFileSync(join(root, provenancePath(BIN)), text);
	return root;
}

/** The floor's verdict: 'staged' or the refusal message. */
function verdict(root: string, staged: ReleaseProvenance, allowDowngrade = false): string {
	try {
		assertNotDowngrade(hostFs(root), BIN, staged, allowDowngrade);
		return 'staged';
	} catch (error) {
		return (error as Error).message;
	}
}

describe('W8b #10 — the downgrade floor orders two builds of ONE release identity', () => {
	test('the stage is read from its tree: identity + commit sha + commit date (anti-vacuity)', () => {
		const staged = stagedProvenance(stageTree(B2));
		expect(staged).toEqual({ release: identity, build_sha: B2.sha, build_date: B2.date });
		// a checkout carries no build: nothing to compare beyond the identity
		expect(stagedProvenance(stageTree(null))).toEqual({
			release: identity,
			build_sha: null,
			build_date: null,
		});
	});

	test("root's record round-trips the build (what scriptWrites writes is what the floor reads)", () => {
		const record = stagedProvenance(stageTree(B2));
		const root = hostWithRecord(renderProvenance(record));
		expect(readProvenanceRecord(hostFs(root), BIN)).toEqual(record);
		expect(readProvenance(hostFs(root), BIN)).toBe(identity);
	});

	test('an OLDER build of the same identity is refused before any write, naming both commits', () => {
		const root = hostWithRecord(renderProvenance(stagedProvenance(stageTree(B2))));
		const message = verdict(root, stagedProvenance(stageTree(B1)));
		expect(message).not.toBe('staged');
		expect(message).toContain(B1.sha.slice(0, 12));
		expect(message).toContain(B2.sha.slice(0, 12));
		expect(message).toContain('nothing was written');
		expect(message).toContain('--allow-downgrade');
		// the operator says so: it goes through
		expect(verdict(root, stagedProvenance(stageTree(B1)), true)).toBe('staged');
	});

	test('a LATER build of the same identity passes; the same build passes (control)', () => {
		const root = hostWithRecord(renderProvenance(stagedProvenance(stageTree(B2))));
		expect(verdict(root, stagedProvenance(stageTree(B3)))).toBe('staged');
		expect(verdict(root, stagedProvenance(stageTree(B2)))).toBe('staged');
	});

	test('an undecidable order is refused: equal dates, or a record written before the date was', () => {
		const sameDate = { sha: '4'.repeat(40), date: B2.date };
		const root = hostWithRecord(renderProvenance(stagedProvenance(stageTree(B2))));
		expect(verdict(root, stagedProvenance(stageTree(sameDate)))).toContain('--allow-downgrade');
		// a pre-rule record ({release, build_sha} only): even a later build cannot prove it
		const legacy = hostWithRecord(renderProvenance({ release: identity, build_sha: B2.sha }));
		expect(verdict(legacy, stagedProvenance(stageTree(B3)))).toContain('--allow-downgrade');
		expect(verdict(legacy, stagedProvenance(stageTree(B3)), true)).toBe('staged');
	});

	test('an unstamped side is judged by the identity alone (no build to compare)', () => {
		const stamped = hostWithRecord(renderProvenance(stagedProvenance(stageTree(B2))));
		expect(verdict(stamped, stagedProvenance(stageTree(null)))).toBe('staged');
		const unstamped = hostWithRecord(renderProvenance({ release: identity, build_sha: null }));
		expect(verdict(unstamped, stagedProvenance(stageTree(B1)))).toBe('staged');
		// no record at all: no floor
		expect(verdict(hostWithRecord(null), stagedProvenance(stageTree(B1)))).toBe('staged');
	});
});
