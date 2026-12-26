/**
 * RCZ-163 — the copy floor tells the marker store it published from from one the engine's
 * own writers re-created on a bare mount point.
 *
 * THE FINDING. The vanished-tree floor (media_copy.ts refuseVanishedStores, RCY-096) read
 * "`pub/` is a directory" as evidence the media volume is mounted. The marker writers
 * create the store with a recursive mkdir, so ONE publish during an outage recreated
 * `.publication/pub/<key>` on the mount point, the floor passed, and the auto-applied
 * media_copy round withdrew every other marker on every copy host.
 *
 * THE RULE. The store's first writer stamps `store_id.json` (origin `writer`); the floor
 * compares it with its witness under mediaCopyStateDir (another volume) and adopts a new
 * identity only when it has none yet or the identity comes from a COMPLETE rebuild.
 *
 * Legs: the first round adopts; an outage + publish is refused (the RCZ-163 scenario, red
 * on HEAD) by both doors (planCopy, the floor withdrawStrayMarkers calls); the volume back
 * passes; a store replaced on purpose passes after a rebuild; a store with no identity
 * under a witness is refused, yet a host holding nothing is never held; a torn identity is
 * never adopted. Mutants: adoption of a `writer` identity under a witness → red; the
 * floor's identity check removed → red.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import * as nodeFs from 'node:fs';
import {
	existsSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	utimesSync,
	writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { overrideMediaProtectionPathsForTests } from '../../src/core/media/protection.ts';
import type { MediaManifest } from '../../src/core/publication_host/agent_client.ts';
import {
	overrideMediaCopyStateDirForTests,
	planCopy,
	refuseVanishedStores,
} from '../../src/diffusion/targets/mediastore/media_copy.ts';
import {
	applyTableState,
	MARKER_STORE_ID_FILE,
	overrideMediaIndexBaseForTests,
	readMarkerStoreIdentity,
	rebuildMediaIndexStore,
} from '../../src/diffusion/targets/mediastore/media_index.ts';
import { spyFileHandleSync } from '../helpers/file_handle_sync_spy.ts';
import { scratchMediaRoot } from '../helpers/media_scratch_root.ts';

const HOST = 'rcz163';
const DB = 'zzstoreid163_db';
const TABLE = 'zzstoreid163_t';
const TIPO = 'test3';
const QUALITIES = ['image/1.5MB'];

let root: string;
let stateDir: string;
let store: string;

beforeEach(() => {
	root = scratchMediaRoot('dedalo_rcz163_');
	stateDir = mkdtempSync(join(tmpdir(), 'dedalo_rcz163_state_'));
	store = join(root, '.publication');
	overrideMediaProtectionPathsForTests({ mediaRoot: root, authStorePath: join(stateDir, 'auth') });
	overrideMediaIndexBaseForTests(store);
	overrideMediaCopyStateDirForTests(stateDir);
});

afterEach(() => {
	overrideMediaCopyStateDirForTests(null);
	overrideMediaIndexBaseForTests(null);
	overrideMediaProtectionPathsForTests(null);
	rmSync(root, { recursive: true, force: true });
	rmSync(stateDir, { recursive: true, force: true });
	rmSync(`${root}.mounted`, { recursive: true, force: true });
});

const witness = (): string | null => {
	const file = join(stateDir, 'marker_store_witness.json');
	return existsSync(file) ? (JSON.parse(readFileSync(file, 'utf8')) as { id: string }).id : null;
};

/** The floor's verdict for a host holding `held` files/markers: null = passes, else the message. */
async function floor(held = 5): Promise<string | null> {
	try {
		await refuseVanishedStores(HOST, held);
		return null;
	} catch (error) {
		expect((error as { code?: string }).code).toBe('media.not_configured');
		return (error as Error).message;
	}
}

/** The volume drops: the real store goes away (kept aside), the mount point stays. */
function unmount(): void {
	renameSync(store, `${root}.mounted`);
}

/** The volume is back: whatever a writer made on the bare mount point is covered again. */
function remount(): void {
	rmSync(store, { recursive: true, force: true });
	renameSync(`${root}.mounted`, store);
}

/** A copy host holding markers of records 1..3 (no files), for planCopy. */
const manifest = async (): Promise<MediaManifest> => ({
	entries: [],
	irregular: [],
	markers: [`${TIPO}_1`, `${TIPO}_2`, `${TIPO}_3`],
});

describe('RCZ-163: the marker store the floor trusts is the one it published from', () => {
	test('the first round adopts the store a writer stamped', async () => {
		await applyTableState(DB, TABLE, TIPO, [1, 2, 3], []);
		const identity = await readMarkerStoreIdentity(store);
		expect(identity?.origin).toBe('writer');
		expect(await floor()).toBeNull();
		expect(witness()).toBe(identity?.id ?? 'missing');
	});

	test('RDA-571: a media volume with no hard links: publishes land, the store is stamped once, no temp stays', async () => {
		for (const code of ['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS']) {
			rmSync(store, { recursive: true, force: true });
			const link = spyOn(nodeFs.promises, 'link').mockImplementation(async () => {
				throw Object.assign(new Error(code), { code });
			});
			try {
				await Promise.all([
					applyTableState(DB, TABLE, TIPO, [1], []),
					applyTableState(DB, TABLE, TIPO, [2], []),
				]);
				const first = await readMarkerStoreIdentity(store);
				expect(first?.origin, code).toBe('writer');
				await applyTableState(DB, TABLE, TIPO, [3], [1]);
				expect(await readMarkerStoreIdentity(store), code).toEqual(first);
				expect(link, code).toHaveBeenCalled();
			} finally {
				link.mockRestore();
			}
			expect(readdirSync(join(store, 'pub')).sort(), code).toEqual([`${TIPO}_2`, `${TIPO}_3`]);
			const kept = readdirSync(store);
			expect(kept.length).toBeGreaterThan(1);
			expect(kept.filter((name) => name.includes('.tmp-'))).toEqual([]);
		}
		// any other refusal is still a failure
		rmSync(store, { recursive: true, force: true });
		const link = spyOn(nodeFs.promises, 'link').mockImplementation(async () => {
			throw Object.assign(new Error('EIO'), { code: 'EIO' });
		});
		try {
			await expect(applyTableState(DB, TABLE, TIPO, [1], [])).rejects.toThrow('EIO');
		} finally {
			link.mockRestore();
		}
	});

	test('an outage + one publish: the re-created store is REFUSED by the floor and by planCopy', async () => {
		await applyTableState(DB, TABLE, TIPO, [1, 2, 3], []);
		expect(await floor()).toBeNull();
		unmount();
		await applyTableState(DB, TABLE, TIPO, [4], []); // data publication needs no media volume
		expect(existsSync(join(store, 'pub', `${TIPO}_4`))).toBe(true); // "pub/ exists" — fabricated
		expect(await floor()).toContain('is not the one this server has been publishing from');
		await expect(planCopy(HOST, { qualities: () => QUALITIES, manifest })).rejects.toThrow(
			'is not the one this server has been publishing from',
		);
		// a host holding nothing has nothing to lose: never held
		expect(await floor(0)).toBeNull();
		remount();
		expect(await floor()).toBeNull(); // the volume back: the round passes again
	});

	test('a store replaced on purpose passes once a COMPLETE rebuild stamped it', async () => {
		await applyTableState(DB, TABLE, TIPO, [1], []);
		expect(await floor()).toBeNull();
		const first = witness();
		rmSync(store, { recursive: true, force: true });
		await applyTableState(DB, TABLE, TIPO, [1], []);
		expect(await floor()).not.toBeNull(); // a writer's store: refused
		const report = await rebuildMediaIndexStore([], async () => []);
		expect(report.ok).toBe(true);
		expect((await readMarkerStoreIdentity(store))?.origin).toBe('rebuild');
		expect(await floor()).toBeNull();
		expect(witness()).not.toBe(first); // adopted
	});

	test('no identity under a witness, or a torn one, is refused — never adopted', async () => {
		await applyTableState(DB, TABLE, TIPO, [1], []);
		expect(await floor()).toBeNull();
		const adopted = witness();
		rmSync(join(store, MARKER_STORE_ID_FILE));
		expect(await floor()).toContain('its identity is absent');
		writeFileSync(join(store, MARKER_STORE_ID_FILE), '{"id":');
		expect(await floor()).toContain('is not the one this server has been publishing from');
		expect(witness()).toBe(adopted);
	});

	test("review 4 of RCZ-163: the store identity is made durable — a writer's first stamp and a rebuild's re-stamp each fsync the STORE directory once the identity is in place", async () => {
		const identityFile = join(store, MARKER_STORE_ID_FILE);
		/** Per fsync: the store directory (same inode)? and the identity's origin at that moment. */
		const observe = (calls: { storeDir: boolean; origin: string | null }[]) => (fd: number) => {
			const stat = nodeFs.fstatSync(fd);
			const storeIno = existsSync(store) ? nodeFs.statSync(store).ino : -1;
			calls.push({
				storeDir: stat.isDirectory() && stat.ino === storeIno,
				origin: existsSync(identityFile)
					? ((JSON.parse(readFileSync(identityFile, 'utf8')) as { origin?: string }).origin ?? null)
					: null,
			});
		};
		const stamped: { storeDir: boolean; origin: string | null }[] = [];
		const first = await spyFileHandleSync(observe(stamped));
		try {
			await applyTableState(DB, TABLE, TIPO, [1], []); // a fresh store: the writer stamps it
		} finally {
			first.mockRestore();
		}
		expect(
			stamped.filter((call) => call.storeDir && call.origin === 'writer').length,
		).toBeGreaterThan(0);
		const restamped: { storeDir: boolean; origin: string | null }[] = [];
		const second = await spyFileHandleSync(observe(restamped));
		try {
			expect((await rebuildMediaIndexStore([], async () => [])).ok).toBe(true);
		} finally {
			second.mockRestore();
		}
		expect(
			restamped.filter((call) => call.storeDir && call.origin === 'rebuild').length,
		).toBeGreaterThan(0);
	});

	test('review 2 of RCZ-163: an adopted witness is made durable — the state dir is fsynced AFTER the witness is in place', async () => {
		await applyTableState(DB, TABLE, TIPO, [1, 2, 3], []);
		const witnessFile = join(stateDir, 'marker_store_witness.json');
		// per fsync: is it the STATE DIRECTORY (same inode), and is the witness already in place?
		const stateIno = nodeFs.statSync(stateDir).ino;
		const calls: { stateDir: boolean; witness: boolean }[] = [];
		const fsyncs = await spyFileHandleSync((fd) => {
			const stat = nodeFs.fstatSync(fd);
			calls.push({
				stateDir: stat.isDirectory() && stat.ino === stateIno,
				witness: existsSync(witnessFile),
			});
		});
		try {
			expect(await floor()).toBeNull();
		} finally {
			fsyncs.mockRestore();
		}
		expect(witness()).not.toBeNull(); // floor: it adopted
		expect(calls.filter((call) => call.stateDir && call.witness).length).toBeGreaterThan(0);
		// a second round adopts nothing: no write, no fsync
		const again: boolean[] = [];
		const quiet = await spyFileHandleSync(() => {
			again.push(true);
		});
		try {
			expect(await floor()).toBeNull();
		} finally {
			quiet.mockRestore();
		}
		expect(again).toEqual([]);
	});

	test('review of RCZ-163: concurrent rounds adopting the witness at once never fail each other', async () => {
		await applyTableState(DB, TABLE, TIPO, [1, 2, 3], []);
		const identity = await readMarkerStoreIdentity(store);
		const verdicts = await Promise.all(Array.from({ length: 12 }, () => floor()));
		expect(verdicts).toEqual(Array.from({ length: 12 }, () => null));
		expect(witness()).toBe(identity?.id ?? 'missing'); // floor: it was adopted
		expect(readdirSync(stateDir).filter((name) => name.includes('.tmp-'))).toEqual([]);
	});

	test('review of RCZ-163: a staging temp a crashed writer left is a temp sibling, swept by the next complete rebuild', async () => {
		await applyTableState(DB, TABLE, TIPO, [1], []);
		const stale = join(store, `${MARKER_STORE_ID_FILE}.tmp-crashed1`);
		const fresh = join(store, `${MARKER_STORE_ID_FILE}.tmp-staging1`);
		writeFileSync(stale, '{}');
		writeFileSync(fresh, '{}');
		const old = new Date(Date.now() - 60 * 60_000);
		utimesSync(stale, old, old);
		const report = await rebuildMediaIndexStore([], async () => []);
		expect(report.ok).toBe(true);
		expect(existsSync(stale)).toBe(false);
		expect(existsSync(fresh)).toBe(true); // a writer staging right now is never touched
		rmSync(fresh);
	});

	test('a store older than its identity, with no witness yet, is judged by the other floors only', async () => {
		await applyTableState(DB, TABLE, TIPO, [1], []);
		rmSync(join(store, MARKER_STORE_ID_FILE));
		expect(await floor()).toBeNull();
		expect(witness()).toBeNull(); // nothing to adopt until a writer stamps it
	});
});
