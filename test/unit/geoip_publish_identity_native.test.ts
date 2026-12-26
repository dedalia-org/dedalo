/**
 * P2-16 + P3-23 — the GeoIP download publishes ONLY its own files and stops reading cleanly.
 *
 * P2-16. Servers sharing one geoip cache dir (CI lanes, a restart overlap, containers on a
 * shared volume) publish under ONE shared name. The attempt used to rename its database
 * into place, THEN hash the shared name for the sidecar, and on a sidecar failure remove
 * the shared name BY PATH — which, if another server had published in between, deleted
 * that server's good database (and pinned the sidecar to bytes it never decompressed).
 * Now: the digest comes from this download's own `.part`, the sidecar is staged under this
 * download's scratch name, and a failure removes only the INODE this download published.
 *
 * P3-23. `pumpToFile` armed one stall timer per read and never cleared it, and a download
 * that stopped early (cap trip, stall, sink failure) only released the reader's lock: the
 * response body kept streaming into nothing.
 *
 * Situation: a private tmp dir per test (no media root, no database); the network is the
 * module's own `streamToFile` / `gunzipWithCaps` seams. The concurrent server is simulated
 * at the one moment it matters — right after this download's database rename — by wrapping
 * `renameSync`.
 *
 * ASSERTED
 *   I1 another server's database published right after ours SURVIVES our failed sidecar
 *      publish (pre-fix: deleted by path);
 *   I2 a successful download's sidecar pins the bytes IT decompressed, and no scratch file
 *      of the download is left;
 *   I3 a dead download's staged sidecar is swept like its other scratch; the published
 *      sidecar never is;
 *   R1 a cap trip CANCELS the body;
 *   R2 every stall timer a pump arms is cleared.
 */

import { afterAll, afterEach, describe, expect, spyOn, test } from 'bun:test';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
	DB_BASENAME,
	downloadCountryDb,
	downloadScratchName,
	pumpToFile,
	sidecarPath,
	sweepStaleScratch,
} from '../../src/core/geoip/download.ts';
import { MMDB_BYTES } from '../helpers/mmdb_fixture.ts';

const SCRATCH = fs.mkdtempSync(join(tmpdir(), 'dd-geoip-identity-'));
const TOKEN = 'identity-token';
const realRename = fs.renameSync;

afterEach(() => {
	// Every spy of this file is restored, whatever a failing assertion left.
	for (const spied of spies.splice(0)) spied.mockRestore();
});

afterAll(() => {
	fs.rmSync(SCRATCH, { recursive: true, force: true });
});

const spies: { mockRestore(): void }[] = [];

function sha256(text: string | Uint8Array): string {
	return createHash('sha256').update(text).digest('hex');
}

/** The module's seams: a fetch that writes a stub `.gz`, a decompress that writes `bytes`. */
function stubbedDownload(bytes: Uint8Array) {
	return {
		scratchToken: TOKEN,
		streamToFile: async (_url: string, dest: string) => {
			fs.writeFileSync(dest, 'GZ');
			return 2;
		},
		gunzipWithCaps: async (_src: string, dest: string) => {
			fs.writeFileSync(dest, bytes);
			return bytes.length;
		},
	};
}

describe('P2-16 — a download publishes and removes only its own files', () => {
	test('I1 another server publishing right after us survives our failed sidecar publish', async () => {
		const dir = join(SCRATCH, 'race');
		fs.mkdirSync(dir, { recursive: true });
		const mmdb = join(dir, DB_BASENAME);
		// The sidecar publish fails: its shared name is a directory nothing can replace.
		fs.mkdirSync(sidecarPath(mmdb));
		const foreign = join(dir, 'other-server.mmdb');
		const renames = spyOn(fs, 'renameSync').mockImplementation((from, to) => {
			realRename(from, to);
			// The other server publishes ITS database the instant ours lands.
			if (to === mmdb && from !== foreign) {
				fs.writeFileSync(foreign, 'OTHER-SERVER-DB');
				realRename(foreign, mmdb);
			}
		});
		spies.push(renames);
		const result = await downloadCountryDb(
			dir,
			'https://mirror.test/db.gz',
			stubbedDownload(MMDB_BYTES),
		);
		// The floor: our database WAS published (a run that never reached the shared name
		// would pass the survival check vacuously).
		expect(renames.mock.calls.some(([, to]) => to === mmdb)).toBe(true);
		expect(result.ok).toBe(false);
		expect(fs.readFileSync(mmdb, 'utf8')).toBe('OTHER-SERVER-DB');
	});

	test('I2 the sidecar pins the bytes this download decompressed; no scratch is left', async () => {
		const dir = join(SCRATCH, 'clean');
		const result = await downloadCountryDb(
			dir,
			'https://mirror.test/db.gz',
			stubbedDownload(MMDB_BYTES),
		);
		expect(result).toEqual({ ok: true, mmdbPath: join(dir, DB_BASENAME) });
		const mmdb = join(dir, DB_BASENAME);
		expect(fs.readFileSync(sidecarPath(mmdb), 'utf8')).toBe(
			`${sha256(MMDB_BYTES)}  ${DB_BASENAME}\n`,
		);
		expect(fs.readdirSync(dir).sort()).toEqual([DB_BASENAME, `${DB_BASENAME}.sha256`]);
	});

	test('I3 a dead download staged sidecar is swept; the published sidecar never is', () => {
		const dir = join(SCRATCH, 'sweep');
		fs.mkdirSync(dir, { recursive: true });
		const staged = join(dir, downloadScratchName('sha256part', 'dead'));
		const published = sidecarPath(join(dir, DB_BASENAME));
		fs.writeFileSync(staged, 'x');
		fs.writeFileSync(published, 'y');
		const old = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
		fs.utimesSync(staged, old, old);
		fs.utimesSync(published, old, old);
		expect(sweepStaleScratch(dir)).toEqual([downloadScratchName('sha256part', 'dead')]);
		expect(fs.existsSync(staged)).toBe(false);
		expect(fs.existsSync(published)).toBe(true);
	});
});

describe('P3-23 — a pump that stops reading cancels the body and leaves no timer', () => {
	test('R1 a cap trip cancels the body', async () => {
		let cancelled = false;
		const body = new ReadableStream<Uint8Array>({
			pull(controller) {
				controller.enqueue(new Uint8Array(100));
			},
			cancel() {
				cancelled = true;
			},
		});
		await expect(pumpToFile(body, join(SCRATCH, 'capped.gz'), 150)).rejects.toThrow(/150-byte cap/);
		expect(cancelled).toBe(true);
	});

	test('R2 every stall timer a pump arms is cleared', async () => {
		const STALL_MS = 987_654; // a delay nothing else arms, so the pump's timers are identifiable
		const armed = new Set<unknown>();
		const cleared = new Set<unknown>();
		const realSetTimeout = globalThis.setTimeout;
		const realClearTimeout = globalThis.clearTimeout;
		const sets = spyOn(globalThis, 'setTimeout').mockImplementation(((
			handler: () => void,
			delay?: number,
		) => {
			const timer = realSetTimeout(handler, delay);
			if (delay === STALL_MS) armed.add(timer);
			return timer;
		}) as typeof setTimeout);
		const clears = spyOn(globalThis, 'clearTimeout').mockImplementation(((
			timer: ReturnType<typeof setTimeout>,
		) => {
			cleared.add(timer);
			realClearTimeout(timer);
		}) as typeof clearTimeout);
		spies.push(sets, clears);
		const chunks = Array.from({ length: 5 }, () => new Uint8Array(10));
		let i = 0;
		const body = new ReadableStream<Uint8Array>({
			pull(controller) {
				if (i >= chunks.length) controller.close();
				else controller.enqueue(chunks[i++]);
			},
		});
		expect(await pumpToFile(body, join(SCRATCH, 'drained.gz'), 1000, STALL_MS)).toBe(50);
		// The floor: one timer per read (5 chunks + the final done read).
		expect([...armed]).toHaveLength(6);
		expect([...armed].filter((timer) => !cleared.has(timer))).toEqual([]);
	});
});
