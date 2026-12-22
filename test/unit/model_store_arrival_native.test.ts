/**
 * Gate (RCX-159 / RCX-160): the model store's serving door never judges a file
 * that is still ARRIVING, and a cold weight is hashed once however many ask.
 *
 * Before:
 *  - the transport wrote straight onto the final name, so a curator's request
 *    during a download (or an rsync seeding the store) hashed a half-written
 *    weight, found it mismatching its pin, and QUARANTINED it — the download in
 *    progress destroyed by the door meant to protect it;
 *  - N concurrent requests for a cold gigabyte weight each started their own
 *    streaming hash (the verdict cache was filled only after a hash finished).
 *
 * Now (asserted on the REAL downloader, serving door and digest cache, against
 * a LOOPBACK hub that holds a body half-sent — never the network):
 *  - bytes arrive under `<file>.part`; the final name appears only by an atomic
 *    rename of verified bytes, and `.part` is never servable;
 *  - a file SHORTER than the size its digest belongs to is absent (404), left in
 *    place, never quarantined;
 *  - concurrent `verifiedDigest` calls on one cold file share ONE hash.
 *
 * HERMETIC: mkdtemp store, Bun.serve on port 0, no database.
 */

import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { QUARANTINE_DIR } from '../../src/core/files/integrity.ts';
import { downloadModel } from '../../src/core/model_store/model_fetch.ts';
import { forgetVerdict, verifiedDigest } from '../../src/core/model_store/model_integrity.ts';
import { recordFileComplete } from '../../src/core/model_store/model_manifest.ts';
import { type PinTable, readPinTable } from '../../src/core/model_store/model_pins.ts';
import { AI_MODEL_URL_PREFIX, serveModelRequest } from '../../src/core/model_store/model_store.ts';
import { loopbackHopVetter } from '../helpers/loopback_download_vetter.ts';

const sha256 = (bytes: string | Uint8Array): string =>
	createHash('sha256').update(bytes).digest('hex');

const MODEL = 'fixture-org/arrival-FIXTURE';
const REVISION = 'fedcba9876543210fedcba9876543210fedcba98';
const WEIGHT = 'onnx/model.onnx';
const FILES: Record<string, string> = {
	'preprocessor_config.json': '{"feature_size":1}',
	'config.json': '{"model_type":"pyannote"}',
	[WEIGHT]: `FIXTURE-ARRIVAL-BYTES-${'y'.repeat(4_096)}`,
};

const PINS: PinTable = {
	models: {
		[MODEL]: {
			revision: REVISION,
			pinned_at: '2026-11-30',
			reason: 'gate fixture',
			files: Object.fromEntries(
				Object.entries(FILES).map(([file, bytes]) => [
					file,
					{ sha256: sha256(bytes), size: Buffer.byteLength(bytes) },
				]),
			),
		},
	},
	unpinned: {},
};

let scratch = '';
let store = '';
let priorStoreEnv: string | undefined;
let hub: ReturnType<typeof Bun.serve>;
let hubBase = '';
/** Resolves when the test lets the half-sent weight finish. */
let release: () => void = () => {};

beforeAll(() => {
	scratch = mkdtempSync(join(tmpdir(), 'dd_model_arrival_'));
	store = join(scratch, 'store');
	mkdirSync(store, { recursive: true });
	priorStoreEnv = process.env.DEDALO_AI_MODEL_STORE;
	process.env.DEDALO_AI_MODEL_STORE = store;

	hub = Bun.serve({
		port: 0,
		hostname: '127.0.0.1',
		fetch(request) {
			const path = new URL(request.url).pathname;
			const file = path.slice(`/${MODEL}/resolve/${REVISION}/`.length);
			const bytes = FILES[file];
			if (bytes === undefined) return new Response('not found', { status: 404 });
			if (file !== WEIGHT) return new Response(bytes);
			const body = Buffer.from(bytes);
			const half = Math.floor(body.length / 2);
			const held = new Promise<void>((resolve) => {
				release = resolve;
			});
			const stream = new ReadableStream<Uint8Array>({
				async start(controller) {
					controller.enqueue(body.subarray(0, half));
					await held;
					controller.enqueue(body.subarray(half));
					controller.close();
				},
			});
			return new Response(stream, {
				headers: { 'Content-Length': String(body.length) },
			});
		},
	});
	hubBase = `http://127.0.0.1:${hub.port}`;
});

afterAll(() => {
	release();
	hub?.stop(true);
	if (priorStoreEnv === undefined) delete process.env.DEDALO_AI_MODEL_STORE;
	else process.env.DEDALO_AI_MODEL_STORE = priorStoreEnv;
	if (scratch !== '') rmSync(scratch, { recursive: true, force: true });
});

const serve = (relPath: string) => {
	const path = `${AI_MODEL_URL_PREFIX}${relPath}`;
	return serveModelRequest(path, new Request(`http://localhost${path}`), true);
};
const quarantined = (): string[] => {
	const dir = join(store, QUARANTINE_DIR);
	return existsSync(dir) ? readdirSync(dir, { recursive: true }).map(String) : [];
};

describe('RCX-159 — a download in progress is invisible to the serving door', () => {
	test('mid-body: the final name is absent, the .part is refused, nothing quarantined', async () => {
		const target = join(store, MODEL, WEIGHT);
		const done = downloadModel(
			MODEL,
			{ model: 'fp32' },
			{
				store,
				quiet: true,
				pins: PINS,
				hubBase,
				vetHop: loopbackHopVetter(hubBase),
				kind: 'diarization',
				commonFiles: ['preprocessor_config.json'],
				optionalFiles: [],
			},
		);
		const partial = `${target}.part`;
		for (let i = 0; i < 250 && !existsSync(partial); i++) await Bun.sleep(20);
		expect(existsSync(partial)).toBe(true);

		expect(existsSync(target)).toBe(false);
		expect((await serve(`${MODEL}/${WEIGHT}`))?.status).toBe(404);
		expect((await serve(`${MODEL}/${WEIGHT}.part`))?.status).toBe(404);
		expect(quarantined()).toEqual([]);

		release();
		const report = await done;
		expect(report.errors).toEqual([]);
		expect(existsSync(partial)).toBe(false);
		expect(existsSync(target)).toBe(true);
		expect((await serve(`${MODEL}/${WEIGHT}`))?.status).toBe(200);
		expect(quarantined()).toEqual([]);
	});

	test('a pinned file SHORTER than its pin (an rsync still copying) → 404, left in place', async () => {
		const [catalogId, pin] = Object.entries(readPinTable().models)[0]!;
		const file = 'config.json';
		expect(pin.files[file]?.size ?? 0).toBeGreaterThan(1);
		const target = join(store, catalogId, file);
		mkdirSync(dirname(target), { recursive: true });
		writeFileSync(target, '{');
		expect((await serve(`${catalogId}/${file}`))?.status).toBe(404);
		expect(existsSync(target)).toBe(true);
		expect(quarantined()).toEqual([]);
	});

	test('a manifest-known file shorter than its recorded size is absent too', async () => {
		const own = 'fixture-org/arrival-own';
		const target = join(store, own, 'config.json');
		mkdirSync(dirname(target), { recursive: true });
		const bytes = '{"model_type":"mine-and-complete"}';
		recordFileComplete(store, own, 'config.json', bytes.length, {
			sha256: sha256(bytes),
			revision: 'local',
		});
		writeFileSync(target, bytes.slice(0, 5));
		expect((await serve(`${own}/config.json`))?.status).toBe(404);
		expect(existsSync(target)).toBe(true);
		writeFileSync(target, bytes);
		expect((await serve(`${own}/config.json`))?.status).toBe(200);
		expect(quarantined()).toEqual([]);
	});
});

describe('RCX-160 — concurrent requests share one hash of a cold file', () => {
	test('16 concurrent verifiedDigest calls → one streaming read, one answer', async () => {
		const path = join(scratch, 'cold.bin');
		writeFileSync(path, Buffer.alloc(4 * 1024 * 1024, 7));
		forgetVerdict(path);
		const reads = spyOn(Bun, 'file');
		try {
			const digests = await Promise.all(Array.from({ length: 16 }, () => verifiedDigest(path)));
			expect(new Set(digests).size).toBe(1);
			expect(digests[0]).toBe(sha256(Buffer.alloc(4 * 1024 * 1024, 7)));
			expect(reads.mock.calls.filter((call) => String(call[0]) === path).length).toBe(1);
		} finally {
			reads.mockRestore();
		}
	});

	test('a changed file is hashed again (the identity still keys the cache)', async () => {
		const path = join(scratch, 'cold.bin');
		await Bun.sleep(5);
		writeFileSync(path, 'changed');
		expect(await verifiedDigest(path)).toBe(sha256('changed'));
	});
});
