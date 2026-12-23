/**
 * Code RESTORE (code_restore.ts) — the update run in reverse, driven seam-first
 * against a TEMP tree (never projectRoot: the live swap is an operator drill).
 *
 * What this gate exists to hold, in the order a restore can hurt:
 *  - the client names a RESTORE POINT, never a path — an unknown name, a
 *    traversal name and a name outside the `dedalo_` grammar all refuse before
 *    anything is joined or moved;
 *  - a point that cannot boot (no package.json / no node_modules) is refused,
 *    because restoring it would leave the installation unable to start;
 *  - the DATABASE HAZARD is confirmed, not assumed: a point holding another
 *    RELEASE IDENTITY — even one of the SAME data triple (beta.5 over beta.7,
 *    U-07) — or the same identity from another archive digest refuses without
 *    `confirm_downgrade` and proceeds with it;
 *  - a failed SECOND rename leaves the live tree BYTE-IDENTICAL (the two
 *    renames are individually atomic, the pair is not);
 *  - the pending sentinel is on disk BEFORE the first rename and carries the
 *    RESTORE POINT's OWN installDigest — a sentinel naming the digest of the
 *    tree we move AWAY would make every restore look like a half-applied swap
 *    to boot_confirm.ts and scream in the log forever;
 *  - the outgoing tree lands as a NEW restore point (a restore is undoable);
 *  - the run lock is the UPDATE's lock, so a restore and an update can never
 *    interleave over one tree.
 *
 * No network, no DB, no zip CLI: a restore point is a directory this file
 * builds, so unlike the update suite every case here is unconditionally LIVE.
 *
 * `restoreCode` runs the full precondition gate (superuser + maintenance mode),
 * so the suite flips maintenance mode on a SCRATCH state file (S1-18 guard
 * below) exactly as test/unit/code_update.test.ts does.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import {
	existsSync,
	lstatSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { readEnv } from '../../src/config/env.ts';
import { setServerState } from '../../src/core/resolve/server_state.ts';
import type { Principal } from '../../src/core/security/permissions.ts';
import { BUILD_INFO_PATH } from '../../src/core/update/build_stamp.ts';
import {
	bunPinOf,
	type CodeRestoreSeams,
	declaredVersionOf,
	honoursSmokeBoot,
	restorabilityOf,
	restoreCode,
	restorePointIsBootable,
	sentinelVersionFor,
} from '../../src/core/update/code_restore.ts';
import {
	acquireRunLockOrRefuse,
	codeStagingDir,
	STAGING_KEEP_MARKER,
	type UpdatePhaseFrame,
} from '../../src/core/update/code_update.ts';
import { INSTALL_STAMP_PATH } from '../../src/core/update/install_stamp.ts';
import { DEDALO_DATA_VERSION } from '../../src/core/update/version.ts';
import { refusalOf } from '../helpers/refusal.ts';
import { scratchDir } from '../helpers/scratch_dir.ts';

const STATE_PATH = readEnv('DEDALO_TS_STATE_PATH');
if (STATE_PATH === undefined) {
	// Scratch state file required (S1-18): this suite flips maintenance_mode.
	throw new Error(
		'update_restore_native.test.ts: DEDALO_TS_STATE_PATH is not set — refusing to run against the live server state file (S1-18)',
	);
}

const SUPERUSER: Principal = { userId: -1, isGlobalAdmin: true, isDeveloper: true } as Principal;
const RUNNING = DEDALO_DATA_VERSION.join('.');
/**
 * What a tree built by `writeTree` calls itself: no build_info.txt stamp, no
 * `.git`, so no tag evidence — the dev identity of its own triple
 * (build_stamp.ts readReleaseIdentityOf). The default running identity the
 * seams plant, so the plain cases compare like with like (U-07).
 */
const RUNNING_IDENTITY = `${RUNNING}-dev`;

const ROOT = scratchDir('code_restore');

beforeAll(() => {
	mkdirSync(ROOT, { recursive: true });
	setServerState({ maintenance_mode: true });
});
afterAll(() => {
	setServerState({ maintenance_mode: false });
	rmSync(ROOT, { recursive: true, force: true });
});

/**
 * Default seams: a temp tree, no restart, the swap-blessed channel — and the
 * RUNNING TREE planted (U-07): the identity a `writeTree` tree resolves to and
 * an UNKNOWN digest, so the identity alone decides unless a case says otherwise
 * (the suite's own checkout is not what these cases compare against).
 */
/**
 * The code-run lock is FREE (RCX-305: an flock whose file is never deleted — so
 * the proof is that another holder gets it, not that the file is gone).
 */
function expectRunLockFree(backupRoot: string): void {
	const release = acquireRunLockOrRefuse(backupRoot, RUNNING);
	release();
}

function restoreSeams(overrides: Partial<CodeRestoreSeams> = {}): CodeRestoreSeams {
	return {
		restart: () => {},
		supervised: true,
		smokeBoot: async () => {},
		channel: 'tree_swap',
		runningIdentity: RUNNING_IDENTITY,
		runningDigest: null,
		...overrides,
	};
}

/** The LIVE tree a restore renames aside — stamped like a real install. */
function buildLiveTree(targetRoot: string, digest: string): void {
	writeTree(targetRoot, RUNNING, digest);
	writeFileSync(join(targetRoot, 'src', 'live_only.ts'), '// only in the live tree');
}

/**
 * A restore point as the swap leaves one: package.json + node_modules (the
 * bootability contract the rollback script leans on), its own version.ts and
 * its own install stamp.
 */
function buildRestorePoint(
	backupRoot: string,
	name: string,
	version: string,
	digest: string | null,
	options: { bootable?: boolean; tag?: string } = {},
): string {
	const dir = join(backupRoot, name);
	writeTree(dir, version, digest, options.tag);
	if (options.bootable === false) rmSync(join(dir, 'node_modules'), { recursive: true });
	return dir;
}

/**
 * The shared tree shape: the markers a restore reads and one payload file.
 *
 * `src/server.ts` and `.bun-version` are not decoration — they are two of the
 * gates. The pre-flight boot only runs against a tree that provably honours
 * DEDALO_SMOKE_BOOT, and a pin other than the running Bun blocks the point
 * outright, so a tree built here has to look like one cut by a current engine.
 */
function writeTree(dir: string, version: string, digest: string | null, tag?: string): void {
	const [major, minor, patch] = version.split('.');
	mkdirSync(join(dir, 'src', 'core', 'update'), { recursive: true });
	mkdirSync(join(dir, 'node_modules', 'dep'), { recursive: true });
	writeFileSync(join(dir, 'package.json'), `{"name":"dedalo","version":"${version}"}`);
	writeFileSync(join(dir, 'node_modules', 'dep', 'index.js'), '// dep');
	writeFileSync(join(dir, '.bun-version'), `${Bun.version}\n`);
	// A current tree (U-07): its boot_confirm compares the release identity.
	writeFileSync(join(dir, 'src', 'core', 'update', 'tree_identity.ts'), '// identity\n');
	writeFileSync(
		join(dir, 'src', 'server.ts'),
		"const smokeBoot = readEnv('DEDALO_SMOKE_BOOT') === 'true';\n",
	);
	writeFileSync(
		join(dir, 'src', 'core', 'update', 'version.ts'),
		`export const DEDALO_DATA_VERSION = Object.freeze([${major}, ${minor}, ${patch}]);\n`,
	);
	if (tag !== undefined) {
		// An expanded release stamp, as `git archive` writes it at an exact tag:
		// the tree then calls itself by that tag (`v7.0.0-beta.5` → 7.0.0-beta.5).
		writeFileSync(
			join(dir, BUILD_INFO_PATH),
			`${'c'.repeat(40)} 2026-10-01T00:00:00+00:00 ${tag}\n`,
		);
	}
	if (digest !== null) {
		writeFileSync(
			join(dir, INSTALL_STAMP_PATH),
			JSON.stringify({ digest, channel: 'master', installed_at: new Date().toISOString() }),
		);
	}
}

/** Recursive content digest of a tree — the "byte-identical" assertion. */
function treeDigest(dir: string): string {
	const hash = createHash('sha256');
	const walk = (d: string): void => {
		for (const name of readdirSync(d).sort()) {
			const full = join(d, name);
			hash.update(name);
			if (lstatSync(full).isDirectory()) walk(full);
			else hash.update(readFileSync(full));
		}
	};
	walk(dir);
	return hash.digest('hex');
}

const DIGEST_A = 'a'.repeat(64);
const DIGEST_B = 'b'.repeat(64);

/** One scratch case dir per test — the pipeline writes into both roots. */
function caseDirs(name: string): { targetRoot: string; backupRoot: string } {
	const base = join(ROOT, name);
	return { targetRoot: join(base, 'live'), backupRoot: join(base, 'backups') };
}

describe('restorabilityOf — the ONE predicate the panel and the pipeline share', () => {
	test('a bootable, version-declaring, pin-matching point is restorable; the three blockers name themselves', () => {
		expect(restorabilityOf({ bootable: true, version: '7.0.0', bun_pin: Bun.version })).toEqual({
			restorable: true,
			reason: null,
		});
		expect(restorabilityOf({ bootable: false, version: '7.0.0', bun_pin: null })).toEqual({
			restorable: false,
			reason: 'not_bootable',
		});
		expect(restorabilityOf({ bootable: true, version: null, bun_pin: null })).toEqual({
			restorable: false,
			reason: 'unknown_version',
		});
		// The swap hands the tree to the RUNNING bun and the smoke boot spawns
		// process.execPath, so a foreign pin can pass pre-flight and then be
		// started on a runtime its node_modules was never built for. The update
		// refuses the same case outright (code_update.ts prepareQuarantine).
		expect(restorabilityOf({ bootable: true, version: '7.0.0', bun_pin: '0.0.1' })).toEqual({
			restorable: false,
			reason: 'bun_pin_mismatch',
		});
		// NO pin is not a mismatch: a tree that pins nothing runs anywhere.
		expect(restorabilityOf({ bootable: true, version: '7.0.0', bun_pin: null }).restorable).toBe(
			true,
		);
		// A version MISMATCH is deliberately restorable — it is the waivable
		// hazard the confirmation exists for, not a blocker.
		expect(
			restorabilityOf({ bootable: true, version: '6.9.9', bun_pin: Bun.version }).restorable,
		).toBe(true);
	});

	test('the facts are read from the point itself', () => {
		const { backupRoot } = caseDirs('facts');
		const good = buildRestorePoint(backupRoot, 'dedalo_7.0.0_x', '7.0.0', DIGEST_A);
		const broken = buildRestorePoint(backupRoot, 'dedalo_7.0.0_y', '7.0.0', null, {
			bootable: false,
		});
		expect(restorePointIsBootable(good)).toBe(true);
		expect(declaredVersionOf(good)).toBe('7.0.0');
		expect(bunPinOf(good)).toBe(Bun.version);
		expect(restorePointIsBootable(broken)).toBe(false);
		expect(declaredVersionOf(join(backupRoot, 'nothing_here'))).toBeNull();
		// An absent `.bun-version` is "no pin", never a pin that can never match.
		expect(bunPinOf(join(backupRoot, 'nothing_here'))).toBeNull();
		// The smoke-boot contract is read from the tree that would have to obey it.
		expect(honoursSmokeBoot(good)).toBe(true);
		rmSync(join(good, 'src', 'server.ts'));
		expect(honoursSmokeBoot(good)).toBe(false);
	});
});

describe('the listing the panel renders IS the listing the pipeline resolves against', () => {
	test('every point carries the verdict facts, and the verdict is the predicate’s', async () => {
		// status.ts's header law, mechanically: the panel may never reach a
		// verdict the pipeline reaches differently. Both sides read THESE rows.
		const { backupRoot } = caseDirs('listing');
		buildRestorePoint(backupRoot, `dedalo_${RUNNING}_ppppppp_1`, RUNNING, DIGEST_A);
		const foreign = buildRestorePoint(backupRoot, `dedalo_${RUNNING}_ppppppp_2`, RUNNING, DIGEST_B);
		writeFileSync(join(foreign, '.bun-version'), '0.0.1\n');
		const { readRestorePoints } = await import('../../src/core/update/status.ts');

		const points = await readRestorePoints(backupRoot);
		expect(points).toHaveLength(2);
		for (const point of points) {
			// `version` is the RELEASE IDENTITY the held tree calls itself, the data
			// triple rides `data_version` (U-07).
			expect(point.version).toBe(RUNNING_IDENTITY);
			expect(point.data_version).toBe(RUNNING);
			expect(typeof point.bootable).toBe('boolean');
			expect(restorabilityOf(point)).toEqual({
				restorable: point.restorable,
				reason: point.restorable_reason,
			});
		}
		const blocked = points.find((point) => point.bun_pin === '0.0.1');
		expect(blocked?.restorable).toBe(false);
		expect(blocked?.restorable_reason).toBe('bun_pin_mismatch');
	});
});

describe('restoreCode refusals (nothing on disk moves)', () => {
	test('an unknown name, a traversal name and a non-dedalo_ name each refuse', async () => {
		const { targetRoot, backupRoot } = caseDirs('names');
		buildLiveTree(targetRoot, DIGEST_A);
		buildRestorePoint(backupRoot, `dedalo_${RUNNING}_aaaaaaa_s`, RUNNING, DIGEST_B);
		const before = treeDigest(targetRoot);

		const unknown = await refusalOf(
			restoreCode(
				{ name: 'dedalo_7.0.0_nope' },
				SUPERUSER,
				restoreSeams({ targetRoot, backupRoot }),
			),
		);
		expect(unknown.code).toBe('update.refused');
		expect(unknown.message).toContain('Unknown restore point');

		// The name grammar refuses BEFORE any join: a separator, a traversal
		// segment, an empty name or a name outside the listing's own prefix.
		for (const name of ['../x', 'a/b', '..', '', 'backups', `../${`dedalo_${RUNNING}_x`}`]) {
			const refusal = await refusalOf(
				restoreCode({ name }, SUPERUSER, restoreSeams({ targetRoot, backupRoot })),
			);
			expect(refusal.code).toBe('request.invalid_options');
			expect(refusal.message).toContain('Malformed restore point name');
		}
		// nothing moved and no run lock was left behind
		expect(treeDigest(targetRoot)).toBe(before);
		expectRunLockFree(backupRoot);
	});

	test('a non-bootable restore point refuses and says why', async () => {
		const { targetRoot, backupRoot } = caseDirs('not_bootable');
		buildLiveTree(targetRoot, DIGEST_A);
		const name = `dedalo_${RUNNING}_bbbbbbb_s`;
		buildRestorePoint(backupRoot, name, RUNNING, DIGEST_B, { bootable: false });
		const before = treeDigest(targetRoot);

		const refusal = await refusalOf(
			restoreCode({ name }, SUPERUSER, restoreSeams({ targetRoot, backupRoot })),
		);
		expect(refusal.code).toBe('update.refused');
		expect(refusal.message).toContain('not bootable');
		expect(treeDigest(targetRoot)).toBe(before);
	});

	test('a point pinning another Bun refuses, naming both runtimes', async () => {
		// The pin the update refuses a RELEASE on, applied to the tree a restore
		// would hand to the same running bun.
		const { targetRoot, backupRoot } = caseDirs('bun_pin');
		buildLiveTree(targetRoot, DIGEST_A);
		const name = `dedalo_${RUNNING}_jjjjjjj_s`;
		const dir = buildRestorePoint(backupRoot, name, RUNNING, DIGEST_B);
		writeFileSync(join(dir, '.bun-version'), '0.0.1\n');
		const before = treeDigest(targetRoot);

		const refusal = await refusalOf(
			restoreCode({ name }, SUPERUSER, restoreSeams({ targetRoot, backupRoot })),
		);
		expect(refusal.code).toBe('update.refused');
		expect(refusal.message).toContain('0.0.1');
		expect(refusal.message).toContain(Bun.version);
		expect(treeDigest(targetRoot)).toBe(before);
	});

	test('an operator SECRET the point does not ship refuses BEFORE the swap could bury it', async () => {
		// The first rename carries the WHOLE live tree into the backup dir. The
		// update refuses this exact state; a restore that proceeded would leave
		// the installation running without its TLS material and with the files in
		// a backup nobody was told about. Both ends of the walk: an entry at the
		// ROOT (the walk starts at prefix '' — this is why dropping the update's
		// root whitelist from this path lost no secret coverage), and one NESTED
		// under a directory the point ships.
		const { targetRoot, backupRoot } = caseDirs('drop_in');
		buildLiveTree(targetRoot, DIGEST_A);
		const name = `dedalo_${RUNNING}_kkkkkkk_s`;
		buildRestorePoint(backupRoot, name, RUNNING, DIGEST_B);
		mkdirSync(join(targetRoot, 'certs'), { recursive: true });
		writeFileSync(join(targetRoot, 'certs', 'server.pem'), '-----BEGIN-----\n');
		const before = treeDigest(targetRoot);

		const rootRefusal = await refusalOf(
			restoreCode({ name }, SUPERUSER, restoreSeams({ targetRoot, backupRoot })),
		);
		expect(rootRefusal.code).toBe('update.refused');
		expect(rootRefusal.message).toContain('secret-shaped');
		expect(rootRefusal.message).toContain('certs');
		expect(treeDigest(targetRoot)).toBe(before);
		rmSync(join(targetRoot, 'certs'), { recursive: true });

		// …and the NESTED secret-shaped walk, under a directory the point ships.
		mkdirSync(join(targetRoot, 'src', 'certs'), { recursive: true });
		writeFileSync(join(targetRoot, 'src', 'certs', 'server.pem'), '-----BEGIN-----\n');
		const nestedRefusal = await refusalOf(
			restoreCode({ name }, SUPERUSER, restoreSeams({ targetRoot, backupRoot })),
		);
		expect(nestedRefusal.code).toBe('update.refused');
		expect(nestedRefusal.message).toContain('secret-shaped');
		expect(existsSync(join(targetRoot, 'src', 'certs', 'server.pem'))).toBe(true);
	});

	test('an OLDER point restores even though later releases added root entries', async () => {
		// THE REGRESSION (2026-08-26). The restore path inherited the update's
		// ROOT WHITELIST, which reads `shipped` from the tree about to land —
		// sound only while that tree is NEWER. Here it is OLDER, so every root
		// entry a later release added (SECURITY.md in f6ded58d80, cliff.toml in
		// 8a26b27a6d, install.sh in 7e3a27e026 …) read as "unaccounted" and the
		// restore refused, telling the operator to DELETE SHIPPED FILES. Neither
		// the first gate nor the live drill caught it: both built the point and
		// the live tree from the same shape, so no root-entry delta existed.
		const { targetRoot, backupRoot } = caseDirs('older_point');
		buildLiveTree(targetRoot, DIGEST_A);
		const name = `dedalo_${RUNNING}_ppppppp_s`;
		buildRestorePoint(backupRoot, name, RUNNING, DIGEST_B);
		// shipped by the RUNNING release, absent from the older point
		writeFileSync(join(targetRoot, 'SECURITY.md'), '# Security\n');
		writeFileSync(join(targetRoot, 'cliff.toml'), '[changelog]\n');

		const answer = await restoreCode({ name }, SUPERUSER, restoreSeams({ targetRoot, backupRoot }));
		expect(answer.ok).toBe(true);
		// the point landed, and the outgoing tree (with its extra root files) is
		// the new restore point — nothing was lost, it just moved aside
		expect(existsSync(join(targetRoot, 'src', 'live_only.ts'))).toBe(false);
		const parked = readdirSync(backupRoot).filter((entry) => entry.startsWith('dedalo_'));
		expect(parked).toHaveLength(1);
		expect(existsSync(join(backupRoot, parked[0] as string, 'SECURITY.md'))).toBe(true);
	});

	test('a point declaring no version refuses — provenance that cannot be read is not restored', async () => {
		const { targetRoot, backupRoot } = caseDirs('no_version');
		buildLiveTree(targetRoot, DIGEST_A);
		const name = `dedalo_${RUNNING}_ccccccc_s`;
		const dir = buildRestorePoint(backupRoot, name, RUNNING, DIGEST_B);
		rmSync(join(dir, 'src', 'core', 'update', 'version.ts'));

		const refusal = await refusalOf(
			restoreCode({ name }, SUPERUSER, restoreSeams({ targetRoot, backupRoot })),
		);
		expect(refusal.code).toBe('update.refused');
		expect(refusal.message).toContain('does not declare a Dédalo version');
	});
});

describe('RDA-398: a restore whose job was stopped does not swap', () => {
	test('stopped during the smoke boot: refused, nothing renamed, no restart, lock released', async () => {
		const { targetRoot, backupRoot } = caseDirs('stopped');
		buildLiveTree(targetRoot, DIGEST_A);
		const name = `dedalo_${RUNNING}_eeeeeee_t`;
		buildRestorePoint(backupRoot, name, RUNNING, DIGEST_B);
		const before = treeDigest(targetRoot);
		const job = new AbortController();
		let restarted = false;
		const refusal = await refusalOf(
			restoreCode(
				{ name },
				SUPERUSER,
				restoreSeams({
					targetRoot,
					backupRoot,
					restart: () => {
						restarted = true;
					},
					smokeBoot: async () => job.abort(),
					signal: job.signal,
				}),
			),
		);
		expect(job.signal.aborted, 'FLOOR: the smoke boot ran').toBe(true);
		expect(refusal.code).toBe('update.refused');
		expect(refusal.message).toContain('Code restore stopped');
		expect(treeDigest(targetRoot)).toBe(before);
		expect(restarted).toBe(false);
		expectRunLockFree(backupRoot);
	});
});

describe('RCX-304: the point is re-proved right before the swap (W9 review S2-5)', () => {
	test('a point turned husk DURING the smoke boot is refused at the swap — nothing renamed, no restart, lock released', async () => {
		const { targetRoot, backupRoot } = caseDirs('husk_at_swap');
		buildLiveTree(targetRoot, DIGEST_A);
		const name = `dedalo_${RUNNING}_eeeeeee_s`;
		const dir = buildRestorePoint(backupRoot, name, RUNNING, DIGEST_B);
		const before = treeDigest(targetRoot);
		let restarted = false;
		let booted = false;
		const refusal = await refusalOf(
			restoreCode(
				{ name },
				SUPERUSER,
				restoreSeams({
					targetRoot,
					backupRoot,
					restart: () => {
						restarted = true;
					},
					// the last seam before the swap: the point loses node_modules mid-run
					smokeBoot: async (pointDir) => {
						booted = true;
						rmSync(join(pointDir, 'node_modules'), { recursive: true, force: true });
					},
				}),
			),
		);
		expect(booted).toBe(true);
		expect(refusal.code).toBe('update.refused');
		expect(refusal.message).toContain('is no longer complete');
		expect(treeDigest(targetRoot)).toBe(before);
		expect(existsSync(dir)).toBe(true);
		expect(restarted).toBe(false);
		expectRunLockFree(backupRoot);
	});
});

describe('the database hazard is CONFIRMED, never assumed', () => {
	test('a version mismatch refuses without confirm_downgrade and proceeds with it', async () => {
		const { targetRoot, backupRoot } = caseDirs('downgrade');
		buildLiveTree(targetRoot, DIGEST_A);
		const name = 'dedalo_6.9.9_ddddddd_s';
		buildRestorePoint(backupRoot, name, '6.9.9', DIGEST_B);
		const before = treeDigest(targetRoot);

		const refusal = await refusalOf(
			restoreCode({ name }, SUPERUSER, restoreSeams({ targetRoot, backupRoot })),
		);
		expect(refusal.code).toBe('update.refused');
		expect(refusal.message).toContain('6.9.9');
		expect(refusal.message).toContain('does NOT revert database migrations');
		expect(refusal.message).toContain('confirm_downgrade');
		expect(treeDigest(targetRoot)).toBe(before);

		// …and the SAME request with the waiver runs the whole pipeline.
		const out = await restoreCode(
			{ name, confirm_downgrade: true },
			SUPERUSER,
			restoreSeams({ targetRoot, backupRoot }),
		);
		expect(out.ok).toBe(true);
		expect(out.data).toEqual({ version: '6.9.9-dev' });
		expect(declaredVersionOf(targetRoot)).toBe('6.9.9');
	});
});

describe('a CHANGE is the release identity or the archive digest, never the data triple (U-07)', () => {
	test('beta.5 over a running beta.7 of the SAME data triple refuses without confirm_downgrade', async () => {
		// THE FINDING: both trees declare data triple 7.0.0, so the old
		// triple-keyed check saw "no change" and restored silently.
		const { targetRoot, backupRoot } = caseDirs('same_triple_beta');
		buildLiveTree(targetRoot, DIGEST_A);
		const name = `dedalo_${RUNNING}-beta.5_bbbbbbb_s`;
		buildRestorePoint(backupRoot, name, RUNNING, DIGEST_B, { tag: `v${RUNNING}-beta.5` });
		const before = treeDigest(targetRoot);
		const seams = restoreSeams({
			targetRoot,
			backupRoot,
			runningIdentity: `${RUNNING}-beta.7`,
			runningDigest: DIGEST_A,
		});

		const refusal = await refusalOf(restoreCode({ name }, SUPERUSER, seams));
		expect(refusal.code).toBe('update.refused');
		// the sentence names both IDENTITIES, never the shared triple alone
		expect(refusal.message).toContain(`${RUNNING}-beta.5`);
		expect(refusal.message).toContain(`${RUNNING}-beta.7`);
		expect(refusal.message).toContain('confirm_downgrade');
		expect(treeDigest(targetRoot)).toBe(before);

		const out = await restoreCode({ name, confirm_downgrade: true }, SUPERUSER, seams);
		expect(out.ok).toBe(true);
		expect(out.data).toEqual({ version: `${RUNNING}-beta.5` });
	});

	test('the same identity from ANOTHER archive digest refuses without confirmation', async () => {
		// Two developer builds of one identity: only the digest tells them apart.
		const { targetRoot, backupRoot } = caseDirs('same_identity_other_digest');
		buildLiveTree(targetRoot, DIGEST_A);
		const name = `dedalo_${RUNNING_IDENTITY}_bbbbbbb_s`;
		buildRestorePoint(backupRoot, name, RUNNING, DIGEST_B);
		const before = treeDigest(targetRoot);

		const refusal = await refusalOf(
			restoreCode(
				{ name },
				SUPERUSER,
				restoreSeams({ targetRoot, backupRoot, runningDigest: DIGEST_A }),
			),
		);
		expect(refusal.code).toBe('update.refused');
		expect(refusal.message).toContain(DIGEST_B.slice(0, 7));
		expect(refusal.message).toContain(DIGEST_A.slice(0, 7));
		expect(treeDigest(targetRoot)).toBe(before);
	});

	test('the same identity AND the same digest needs no waiver', async () => {
		const { targetRoot, backupRoot } = caseDirs('same_identity_same_digest');
		buildLiveTree(targetRoot, DIGEST_A);
		const name = `dedalo_${RUNNING_IDENTITY}_bbbbbbb_s`;
		buildRestorePoint(backupRoot, name, RUNNING, DIGEST_B);

		const out = await restoreCode(
			{ name },
			SUPERUSER,
			restoreSeams({ targetRoot, backupRoot, runningDigest: DIGEST_B }),
		);
		expect(out.ok).toBe(true);
	});

	test('the outgoing tree is named after the RUNNING identity, and the sentinel says both identities', async () => {
		const { targetRoot, backupRoot } = caseDirs('identity_named_backup');
		buildLiveTree(targetRoot, DIGEST_A);
		const name = `dedalo_${RUNNING}-beta.5_bbbbbbb_s`;
		buildRestorePoint(backupRoot, name, RUNNING, DIGEST_B, { tag: `v${RUNNING}-beta.5` });

		const out = await restoreCode(
			{ name, confirm_downgrade: true },
			SUPERUSER,
			restoreSeams({ targetRoot, backupRoot, runningIdentity: `${RUNNING}-beta.7` }),
		);
		expect(out.ok).toBe(true);
		const parked = readdirSync(backupRoot).filter((entry) => entry.startsWith('dedalo_'));
		expect(parked).toHaveLength(1);
		expect(parked[0]).toStartWith(`dedalo_${RUNNING}-beta.7_${DIGEST_A.slice(0, 7)}_`);
		const sentinel = JSON.parse(
			readFileSync(join(backupRoot, 'last_code_update.json'), 'utf8'),
		) as Record<string, unknown>;
		expect(sentinel.version).toBe(`${RUNNING}-beta.5`);
		expect(sentinel.previousVersion).toBe(`${RUNNING}-beta.7`);
	});
});

describe('the sentinel speaks the RESTORED tree’s language (its boot_confirm runs the compare)', () => {
	test('a pre-U-07 tree compares the data triple; a U-07 tree the release identity', () => {
		const dir = scratchDir('restore_sentinel_language');
		const point = { name: 'p', dir, version: '7.0.0-beta.7', dataVersion: '7.0.0', digest: null };
		expect(sentinelVersionFor(point)).toBe('7.0.0');
		mkdirSync(join(dir, 'src', 'core', 'update'), { recursive: true });
		writeFileSync(join(dir, 'src', 'core', 'update', 'tree_identity.ts'), '');
		expect(sentinelVersionFor(point)).toBe('7.0.0-beta.7');
		expect(sentinelVersionFor({ ...point, dir: join(dir, 'gone'), dataVersion: null })).toBe(
			'7.0.0-beta.7',
		);
	});
});

describe('the full restore swap against a temp tree', () => {
	test('the point lands, the outgoing tree becomes a NEW restore point, the sentinel carries the POINT’s digest', async () => {
		const { targetRoot, backupRoot } = caseDirs('swap');
		buildLiveTree(targetRoot, DIGEST_A);
		// .git is a PRESERVED root entry: it must be carried into the restored tree.
		mkdirSync(join(targetRoot, '.git'), { recursive: true });
		writeFileSync(join(targetRoot, '.git', 'HEAD'), 'ref: refs/heads/v7');
		const name = `dedalo_${RUNNING}_bbbbbbb_s`;
		buildRestorePoint(backupRoot, name, RUNNING, DIGEST_B);
		writeFileSync(join(backupRoot, name, 'src', 'point_only.ts'), '// only in the point');

		let restarted = '';
		const frames: UpdatePhaseFrame[] = [];
		let smokeBooted = '';
		const out = await restoreCode(
			{ name },
			SUPERUSER,
			restoreSeams({
				targetRoot,
				backupRoot,
				restart: (reason) => {
					restarted = reason;
				},
				smokeBoot: async (dir) => {
					smokeBooted = dir;
				},
				onPhase: (frame) => frames.push(frame),
			}),
		);

		expect(out.ok).toBe(true);
		expect(out.data).toEqual({ version: RUNNING_IDENTITY });
		expect(String(out.msg)).toContain(`Restored Dédalo ${RUNNING_IDENTITY} from ${name}`);
		expect(restarted).toContain(name);
		// THE NEW STEP: the backup was proven to boot BEFORE the live tree moved.
		expect(smokeBooted).toBe(join(backupRoot, name));
		// the point's tree is in place, the live-only file is gone, .git carried over
		expect(existsSync(join(targetRoot, 'src', 'point_only.ts'))).toBe(true);
		expect(existsSync(join(targetRoot, 'src', 'live_only.ts'))).toBe(false);
		expect(readFileSync(join(targetRoot, '.git', 'HEAD'), 'utf8')).toContain('refs/heads/v7');
		// the restore point was CONSUMED (moved, not copied)
		expect(existsSync(join(backupRoot, name))).toBe(false);
		// the OUTGOING tree is a new restore point, node_modules included
		const points = readdirSync(backupRoot).filter((entry) => entry.startsWith('dedalo_'));
		expect(points).toHaveLength(1);
		const newPoint = join(backupRoot, points[0] as string);
		// named after the tree it HOLDS: the running RELEASE IDENTITY + that tree's digest
		expect(points[0]).toStartWith(`dedalo_${RUNNING_IDENTITY}_${DIGEST_A.slice(0, 7)}_`);
		expect(points[0]).toContain(DIGEST_A.slice(0, 7));
		expect(existsSync(join(newPoint, 'src', 'live_only.ts'))).toBe(true);
		expect(existsSync(join(newPoint, 'node_modules', 'dep', 'index.js'))).toBe(true);
		// THE SENTINEL: the rollback contract's exact flat keys, and the
		// installDigest is the RESTORE POINT's own — never this process's.
		const sentinel = JSON.parse(
			readFileSync(join(backupRoot, 'last_code_update.json'), 'utf8'),
		) as Record<string, unknown>;
		expect(sentinel).toEqual({
			version: RUNNING_IDENTITY,
			previousVersion: RUNNING_IDENTITY,
			updateMode: 'clean',
			stamp: sentinel.stamp,
			backupDir: newPoint,
			installDigest: DIGEST_B,
			status: 'pending',
			rollback_attempted: false,
		});
		// PHASE TRACK: the fetch/install half is `skipped`, so the client's
		// reducer needs no restore-specific branch.
		expect(frames.map((frame) => frame.phase)).toEqual(['preflight', 'swap', 'restart']);
		const first = frames[0] as UpdatePhaseFrame;
		expect(
			first.phases.filter((phase) => phase.status === 'skipped').map((phase) => phase.id),
		).toEqual(['download', 'verify', 'extract', 'deps']);
		const last = frames.at(-1) as UpdatePhaseFrame;
		expect(last.expected_version).toBe(RUNNING_IDENTITY);
		// staging swept, lock released
		expect(existsSync(join(backupRoot, '.code_staging'))).toBe(false);
		expectRunLockFree(backupRoot);
	});

	test('a point that predates DEDALO_SMOKE_BOOT is NOT booted, and the track says `skipped`', async () => {
		// The flag landed 2026-08-23; a tree cut before it ignores it and runs its
		// FULL boot — migrations, schedulers, diffusion, watchers — against the
		// live database, as a second instance, while this process is still
		// serving. Booting it is worse than not checking it, so it is not booted.
		const { targetRoot, backupRoot } = caseDirs('flag_blind');
		buildLiveTree(targetRoot, DIGEST_A);
		const name = `dedalo_${RUNNING}_lllllll_s`;
		const dir = buildRestorePoint(backupRoot, name, RUNNING, DIGEST_B);
		writeFileSync(join(dir, 'src', 'server.ts'), '// a tree cut before the flag existed\n');

		let smokeBooted = '';
		const frames: UpdatePhaseFrame[] = [];
		const out = await restoreCode(
			{ name },
			SUPERUSER,
			restoreSeams({
				targetRoot,
				backupRoot,
				smokeBoot: async (booted) => {
					smokeBooted = booted;
				},
				onPhase: (frame) => frames.push(frame),
			}),
		);

		expect(out.ok).toBe(true);
		expect(smokeBooted).toBe('');
		// `skipped`, never a false `done`: the operator is told the check did not run.
		expect(frames.map((frame) => frame.phase)).toEqual(['swap', 'restart']);
		const first = frames[0] as UpdatePhaseFrame;
		expect(
			first.phases.filter((phase) => phase.status === 'skipped').map((phase) => phase.id),
		).toEqual(['download', 'verify', 'extract', 'deps', 'preflight']);
	});

	test('a point that FAILS its pre-flight boot never touches the live tree', async () => {
		// The one behaviour that makes a restore more than `mv`: a backup dir is a
		// tree nobody has executed since the day it was moved aside. Every other
		// gate in this file seams smokeBoot to a no-op, so without this case the
		// module's whole reason to exist was asserted nowhere.
		const { targetRoot, backupRoot } = caseDirs('preflight_fail');
		buildLiveTree(targetRoot, DIGEST_A);
		const name = `dedalo_${RUNNING}_qqqqqqq_s`;
		const dir = buildRestorePoint(backupRoot, name, RUNNING, DIGEST_B);
		const before = treeDigest(targetRoot);
		const frames: UpdatePhaseFrame[] = [];

		const refusal = await refusalOf(
			restoreCode(
				{ name },
				SUPERUSER,
				restoreSeams({
					targetRoot,
					backupRoot,
					smokeBoot: async () => {
						throw new Error('the restored tree exited 1 during its boot check');
					},
					onPhase: (frame) => frames.push(frame),
				}),
			),
		);

		expect(refusal.code).toBe('update.failed');
		// NOTHING moved: the live tree is byte-identical and the point still exists
		expect(treeDigest(targetRoot)).toBe(before);
		expect(existsSync(join(dir, 'package.json'))).toBe(true);
		expect(readdirSync(backupRoot).filter((entry) => entry.startsWith('dedalo_'))).toEqual([name]);
		// no sentinel was written — it is written INSIDE the swap, which never ran
		expect(existsSync(join(backupRoot, 'last_code_update.json'))).toBe(false);
		// the track blames the phase that actually stopped, and staging + lock are clean
		expect(frames.at(-1)?.phases.find((phase) => phase.status === 'failed')?.id).toBe('preflight');
		expect(existsSync(join(backupRoot, '.code_staging'))).toBe(false);
		expectRunLockFree(backupRoot);
	});

	test('a DOUBLE rename failure never wedges staging with a marker for a tree that is not there', async () => {
		// restoreAfterFailedSwap parks the incoming tree under STAGING_KEEP_MARKER
		// — true for an UPDATE (its quarantine IS staging), false for a restore
		// (the incoming tree is the restore point, staging is empty). The marker
		// there kept an empty dir forever and hard-refused every later update AND
		// restore, on an installation that had just lost its live tree.
		const { targetRoot, backupRoot } = caseDirs('double_fail');
		buildLiveTree(targetRoot, DIGEST_A);
		const name = `dedalo_${RUNNING}_mmmmmmm_s`;
		buildRestorePoint(backupRoot, name, RUNNING, DIGEST_B);

		const refusal = await refusalOf(
			restoreCode(
				{ name },
				SUPERUSER,
				restoreSeams({
					targetRoot,
					backupRoot,
					renameIntoPlace: () => {
						throw new Error('injected second-rename failure');
					},
					renameRestore: () => {
						throw new Error('injected restore-rename failure');
					},
				}),
			),
		);
		expect(refusal.code).toBe('update.failed');
		// both surviving trees are named, and staging is not claimed to hold one
		expect(refusal.message).toContain(name);
		expect(refusal.message).not.toContain('parked in staging');
		expect(existsSync(join(codeStagingDir(backupRoot), STAGING_KEEP_MARKER))).toBe(false);
		expect(existsSync(codeStagingDir(backupRoot))).toBe(false);
		// …so the NEXT attempt is refused on its own merits, never on a marker.
		const next = await refusalOf(
			restoreCode(
				{ name: 'dedalo_7.0.0_nope' },
				SUPERUSER,
				restoreSeams({ targetRoot, backupRoot }),
			),
		);
		expect(next.message).toContain('Unknown restore point');
	});

	test('an UNSTAMPED restore point OMITS installDigest (boot_confirm falls back to the version compare)', async () => {
		const { targetRoot, backupRoot } = caseDirs('unstamped');
		buildLiveTree(targetRoot, DIGEST_A);
		const name = `dedalo_${RUNNING}_eeeeeee_s`;
		buildRestorePoint(backupRoot, name, RUNNING, null);

		const out = await restoreCode({ name }, SUPERUSER, restoreSeams({ targetRoot, backupRoot }));
		expect(out.ok).toBe(true);
		const sentinel = JSON.parse(
			readFileSync(join(backupRoot, 'last_code_update.json'), 'utf8'),
		) as Record<string, unknown>;
		// An EMPTY STRING would scream a mismatch on every boot — the field is absent.
		expect('installDigest' in sentinel).toBe(false);
	});

	test('the pending sentinel is on disk, naming the intended backup dir, BEFORE the first rename', async () => {
		const { targetRoot, backupRoot } = caseDirs('sentinel_order');
		buildLiveTree(targetRoot, DIGEST_A);
		const name = `dedalo_${RUNNING}_fffffff_s`;
		buildRestorePoint(backupRoot, name, RUNNING, DIGEST_B);
		// The first-rename seam observes the disk AT THE MOMENT the live tree is
		// about to move — an end-state assertion could not prove the ordering.
		let observed: { status: unknown; digest: unknown; targetIntact: boolean } | null = null;

		const out = await restoreCode(
			{ name },
			SUPERUSER,
			restoreSeams({
				targetRoot,
				backupRoot,
				renameToBackup: (from, to) => {
					const sentinel = JSON.parse(
						readFileSync(join(backupRoot, 'last_code_update.json'), 'utf8'),
					) as Record<string, unknown>;
					observed = {
						status: sentinel.status,
						digest: sentinel.installDigest,
						targetIntact: existsSync(join(from, 'package.json')),
					};
					renameSync(from, to);
				},
			}),
		);

		expect(out.ok).toBe(true);
		expect(observed).not.toBeNull();
		const seen = observed as unknown as {
			status: unknown;
			digest: unknown;
			targetIntact: boolean;
		};
		expect(seen.status).toBe('pending');
		expect(seen.digest).toBe(DIGEST_B);
		expect(seen.targetIntact).toBe(true); // the live tree had not moved yet
	});

	test('a failed SECOND rename leaves the live tree BYTE-IDENTICAL', async () => {
		const { targetRoot, backupRoot } = caseDirs('rename_fail');
		buildLiveTree(targetRoot, DIGEST_A);
		mkdirSync(join(targetRoot, '.git'), { recursive: true });
		writeFileSync(join(targetRoot, '.git', 'HEAD'), 'ref: refs/heads/v7');
		const before = treeDigest(targetRoot);
		const name = `dedalo_${RUNNING}_ggggggg_s`;
		buildRestorePoint(backupRoot, name, RUNNING, DIGEST_B);

		const refusal = await refusalOf(
			restoreCode(
				{ name },
				SUPERUSER,
				restoreSeams({
					targetRoot,
					backupRoot,
					renameIntoPlace: () => {
						throw new Error('injected rename failure');
					},
				}),
			),
		);
		expect(refusal.code).toBe('update.failed');
		expect(refusal.message).toContain('previous tree was restored');
		// the live tree is back in place, .git included, byte for byte
		expect(treeDigest(targetRoot)).toBe(before);
		// the pre-swap pending sentinel was RETRACTED (nothing for the rollback to do)
		expect(existsSync(join(backupRoot, 'last_code_update.json'))).toBe(false);
		// the restore point survived where it was
		expect(existsSync(join(backupRoot, name, 'package.json'))).toBe(true);
		expectRunLockFree(backupRoot);
	});
});

describe('single-flight: the restore takes the UPDATE’s run lock', () => {
	test('a restore refuses while the update run lock is held', async () => {
		const { targetRoot, backupRoot } = caseDirs('lock_held');
		buildLiveTree(targetRoot, DIGEST_A);
		const name = `dedalo_${RUNNING}_hhhhhhh_s`;
		buildRestorePoint(backupRoot, name, RUNNING, DIGEST_B);
		const before = treeDigest(targetRoot);

		// The lock an updateCode run holds — same path, same file.
		const release = acquireRunLockOrRefuse(backupRoot, '7.0.1');
		try {
			const refusal = await refusalOf(
				restoreCode({ name }, SUPERUSER, restoreSeams({ targetRoot, backupRoot })),
			);
			expect(refusal.code).toBe('update.refused');
			expect(refusal.message).toContain('is already running on this installation');
			expect(treeDigest(targetRoot)).toBe(before);
		} finally {
			release();
		}
	});

	test('an update cannot take the lock while a restore is mid-flight', async () => {
		const { targetRoot, backupRoot } = caseDirs('lock_inflight');
		buildLiveTree(targetRoot, DIGEST_A);
		const name = `dedalo_${RUNNING}_iiiiiii_s`;
		buildRestorePoint(backupRoot, name, RUNNING, DIGEST_B);
		// The smoke-boot seam runs INSIDE the lock, exactly where an update's
		// own acquisition would land.
		// A holder, not a bare `let`: TS narrows a closure-assigned local to its
		// initializer type, and the assertions below read a string.
		const concurrent: { message: string } = { message: '' };
		const out = await restoreCode(
			{ name },
			SUPERUSER,
			restoreSeams({
				targetRoot,
				backupRoot,
				smokeBoot: async () => {
					try {
						acquireRunLockOrRefuse(backupRoot, '7.0.1')();
						concurrent.message = 'TAKEN — the restore did NOT hold the update lock';
					} catch (error) {
						concurrent.message = error instanceof Error ? error.message : String(error);
					}
				},
			}),
		);
		expect(out.ok).toBe(true);
		expect(concurrent.message).toContain('is already running on this installation');
		// …and the holder it names is the RESTORE (its version), not a second update.
		expect(concurrent.message).toContain(RUNNING);
	});
});
