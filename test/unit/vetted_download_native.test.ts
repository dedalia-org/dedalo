/**
 * THE PINNED-DOWNLOAD HOP LOOP (engineering/OUTBOUND_SPEC.md §1, §5): a download that follows
 * redirects vets EVERY hop — https, no credentials, bounded, every resolved address
 * public — BEFORE a socket is opened for it, and pins that socket to the vetted address.
 *
 * Before (C12, CARRY-14): the model downloader followed the hub's CDN redirect blind
 * (curl `-L`, fetch `redirect: 'follow'`), and the installer's Bun zip download did the
 * same with GitHub's — a redirect could send either to a private address (a metadata
 * service, an internal admin port) or to http, and nothing looked.
 *
 * The legs drive the REAL transports against LOOPBACK peers: hub A redirects to B,
 * which stands for the forbidden target and counts every request it gets. The test
 * vetter admits exactly A's origin and hands every other location to the real
 * `vetDownloadHop`, so it is the guard that refuses B. Mutants that must turn this red:
 * fetchHop `redirect: 'follow'`; curl args without `--max-redirs 0`; a
 * followVettedDownload that stops vetting after the first hop.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DedaloError } from '../../src/core/errors/dedalo_error.ts';
import type { HostCtx } from '../../src/core/install/host/contract.ts';
import { hostFs } from '../../src/core/install/host/fs.ts';
import { osRowById } from '../../src/core/install/host/os_support.ts';
import { downloadBunZip } from '../../src/core/install/host/production/runtime.ts';
import type { RunRequest, RunResult } from '../../src/core/install/host/runner.ts';
import { curlFetch, downloadModel, plainFetch } from '../../src/core/model_store/model_fetch.ts';
import type { PinTable } from '../../src/core/model_store/model_pins.ts';
import {
	type AddressLookup,
	DOWNLOAD_MAX_REDIRECTS,
	type DownloadHop,
	type DownloadHopVetter,
	followVettedDownload,
	isAddressRefusal,
	isSsrfRefusal,
	vetDownloadHop,
} from '../../src/core/security/ssrf_guard.ts';
import { loopbackHopVetter } from '../helpers/loopback_download_vetter.ts';

const reasonOf = (error: unknown): unknown =>
	error instanceof DedaloError ? error.coordinates?.reason : undefined;

async function refusal(promise: Promise<unknown>): Promise<unknown> {
	try {
		await promise;
	} catch (error) {
		return error;
	}
	throw new Error('expected a refusal, got an answer');
}

/** A resolver that answers from a table (no machine DNS). */
const tableLookup =
	(table: Record<string, string | readonly string[]>): AddressLookup =>
	async (host) => {
		const entry = table[host];
		if (entry === undefined) throw Object.assign(new Error('ENOTFOUND'), { code: 'ENOTFOUND' });
		const addresses = typeof entry === 'string' ? [entry] : entry;
		return addresses.map((address) => ({ address, family: address.includes(':') ? 6 : 4 }));
	};

describe('vetDownloadHop: the rules of ONE hop', () => {
	const lookup = tableLookup({
		'hub.example': ['93.184.215.14', '2606:2800:21f:cb07:6820:80da:af6b:8b2c'],
		'cdn.example': '10.1.2.3',
	});

	test('a public https hop is admitted with EVERY vetted address its socket may be pinned to', async () => {
		const hop = await vetDownloadHop('https://hub.example/m/resolve/x', null, { lookup });
		expect(hop.url.href).toBe('https://hub.example/m/resolve/x');
		expect(hop.addresses).toEqual(['93.184.215.14', '2606:2800:21f:cb07:6820:80da:af6b:8b2c']);
	});

	test('a relative Location resolves against the hop that answered it', async () => {
		const base = new URL('https://hub.example/a/b');
		const hop = await vetDownloadHop('/next?x=1', base, { lookup });
		expect(hop.url.href).toBe('https://hub.example/next?x=1');
	});

	test('http, credentials, an oversize URL and no URL are refused by SHAPE', async () => {
		const cases: [string, string][] = [
			['http://hub.example/x', 'protocol'],
			['https://u:p@hub.example/x', 'credentials'],
			[`https://hub.example/${'a'.repeat(9000)}`, 'url_too_long'],
			['https://', 'bad_location'],
		];
		for (const [location, reason] of cases) {
			const error = await refusal(vetDownloadHop(location, null, { lookup }));
			expect(isSsrfRefusal(error), location.slice(0, 40)).toBe(true);
			expect(reasonOf(error), location.slice(0, 40)).toBe(reason);
			expect(isAddressRefusal(error)).toBe(false);
		}
	});

	test('a private literal and a name resolving private are refused by ADDRESS', async () => {
		for (const location of ['https://10.0.0.1/x', 'https://cdn.example/x', 'https://[::1]/x']) {
			const error = await refusal(vetDownloadHop(location, null, { lookup }));
			expect(isSsrfRefusal(error), location).toBe(true);
			expect(isAddressRefusal(error), location).toBe(true);
		}
	});
});

describe('followVettedDownload: the loop vets EVERY hop before it is sent', () => {
	test('each redirect is vetted against the hop that answered it; a refused hop is never sent', async () => {
		const vetted: string[] = [];
		const sent: string[] = [];
		const vet = async (location: string, base: URL | null): Promise<DownloadHop> => {
			const url = new URL(location, base ?? undefined);
			vetted.push(`${base?.pathname ?? '-'} → ${url.pathname}`);
			if (url.pathname === '/forbidden') throw new DedaloError('security.ssrf_blocked');
			return { url, addresses: ['203.0.113.9'] };
		};
		const error = await refusal(
			followVettedDownload(
				'https://a.example/start',
				async (hop) => {
					sent.push(hop.url.pathname);
					return { redirect: hop.url.pathname === '/start' ? 'second' : '/forbidden' };
				},
				vet,
			),
		);
		expect(isSsrfRefusal(error)).toBe(true);
		expect(vetted).toEqual(['- → /start', '/start → /second', '/second → /forbidden']);
		expect(sent).toEqual(['/start', '/second']);
	});

	test(`a chain longer than ${DOWNLOAD_MAX_REDIRECTS} redirects is refused`, async () => {
		let sent = 0;
		const error = await refusal(
			followVettedDownload(
				'https://a.example/0',
				async (hop) => {
					sent += 1;
					return { redirect: `/${Number(hop.url.pathname.slice(1)) + 1}` };
				},
				async (location, base) => ({
					url: new URL(location, base ?? undefined),
					addresses: ['1.1.1.1'],
				}),
			),
		);
		expect(reasonOf(error)).toBe('too_many_redirects');
		expect(sent).toBe(DOWNLOAD_MAX_REDIRECTS + 1);
	});
});

// ── the model downloader's two transports, against loopback peers ───────────

/** B: the forbidden target. Counts every request that reaches it. */
let forbidden: ReturnType<typeof Bun.serve>;
const forbiddenHits: string[] = [];
/** A: the hub. `/to-forbidden` → B over http; `/to-private` → https://127.0.0.1 (an address
 * refusal); `/hop` → A's own `/final` (an admitted chain). */
let hub: ReturnType<typeof Bun.serve>;
let hubOrigin = '';
let scratch = '';

const WEIGHTS = 'PINNED-WEIGHTS';
/** Every request the hub saw under `/glob…` (curl URL globbing would multiply them). */
const globHits: string[] = [];

beforeAll(() => {
	scratch = mkdtempSync(join(tmpdir(), 'dd_vetted_download_'));
	forbidden = Bun.serve({
		port: 0,
		hostname: '127.0.0.1',
		fetch(request) {
			forbiddenHits.push(new URL(request.url).pathname);
			return new Response('SECRET');
		},
	});
	hub = Bun.serve({
		port: 0,
		hostname: '127.0.0.1',
		fetch(request) {
			const path = new URL(request.url).pathname;
			if (path === '/to-forbidden' || path.endsWith('/onnx/model.onnx')) {
				return Response.redirect(`http://127.0.0.1:${forbidden.port}/secret`, 302);
			}
			if (path === '/to-private') {
				return Response.redirect(`https://127.0.0.1:${forbidden.port}/secret`, 302);
			}
			if (path === '/hop')
				return new Response('', { status: 302, headers: { location: '/final' } });
			if (path === '/final') return new Response(WEIGHTS);
			if (path.startsWith('/glob')) {
				globHits.push(path);
				return new Response(WEIGHTS);
			}
			return new Response('not found', { status: 404 });
		},
	});
	// A name that does NOT resolve (RFC 6761 .invalid): only a socket pinned to the vetted
	// 127.0.0.1 can reach the hub, so a transport that dropped its pin goes red here
	// (review of 3c50e6c5ea, F2 — `localhost` reached the hub with or without the pin).
	hubOrigin = `http://zz-pin.invalid:${hub.port}`;
});

afterAll(() => {
	hub?.stop(true);
	forbidden?.stop(true);
	if (scratch !== '') rmSync(scratch, { recursive: true, force: true });
});

const transports = {
	fetch: (target: string, url: string) =>
		plainFetch(target, url, 5_000, loopbackHopVetter(hubOrigin)),
	curl: (target: string, url: string) => curlFetch(target, url, true, loopbackHopVetter(hubOrigin)),
} as const;

for (const [arm, transport] of Object.entries(transports)) {
	describe(`model_fetch ${arm} arm`, () => {
		test('a hub redirect to http on another port is refused and NEVER dialled', async () => {
			const target = join(scratch, `${arm}_forbidden.bin`);
			const before = forbiddenHits.length;
			const error = await refusal(transport(target, `${hubOrigin}/to-forbidden`));
			expect(isSsrfRefusal(error)).toBe(true);
			expect(reasonOf(error)).toBe('protocol');
			expect(forbiddenHits.slice(before), 'the forbidden target was reached').toEqual([]);
			expect(existsSync(target), 'the redirect body was written').toBe(false);
		});

		test('a hub redirect to a private https address is refused by ADDRESS', async () => {
			const target = join(scratch, `${arm}_private.bin`);
			const error = await refusal(transport(target, `${hubOrigin}/to-private`));
			expect(isAddressRefusal(error)).toBe(true);
			expect(existsSync(target)).toBe(false);
		});

		test('an admitted chain (hub → its own /final) still downloads the bytes', async () => {
			const target = join(scratch, `${arm}_ok.bin`);
			expect(await transport(target, `${hubOrigin}/hop`)).toBe(true);
			expect(readFileSync(target, 'utf8')).toBe(WEIGHTS);
		});

		test('a hop URL with [] is ONE request, never a curl glob (review F1)', async () => {
			const target = join(scratch, `${arm}_glob.bin`);
			const before = globHits.length;
			expect(await transport(target, `${hubOrigin}/glob[1-3]`)).toBe(true);
			expect(globHits.length - before, 'the hop was expanded into several requests').toBe(1);
		});

		test('a vetted address that refuses the connection fails over to the next (review F3)', async () => {
			// ::1 first: the hub listens on 127.0.0.1 only, so the first pin is refused.
			const twoAddresses: DownloadHopVetter = async (location, base) => {
				const hop = await loopbackHopVetter(hubOrigin)(location, base);
				return hop.url.origin === new URL(hubOrigin).origin
					? { url: hop.url, addresses: ['::1', '127.0.0.1'] }
					: hop;
			};
			const target = join(scratch, `${arm}_failover.bin`);
			const send =
				arm === 'fetch'
					? plainFetch(target, `${hubOrigin}/final`, 5_000, twoAddresses)
					: curlFetch(target, `${hubOrigin}/final`, true, twoAddresses);
			expect(await send).toBe(true);
			expect(readFileSync(target, 'utf8')).toBe(WEIGHTS);
		});
	});
}

describe('downloadModel: a refused hop fails the file and says why', () => {
	test('the weights redirect to the forbidden target → an error line, B never dialled', async () => {
		const MODEL = 'zz-vetted/model';
		const REVISION = 'a'.repeat(40);
		const pins: PinTable = {
			models: {
				[MODEL]: {
					revision: REVISION,
					files: { 'onnx/model.onnx': { sha256: 'b'.repeat(64), size: WEIGHTS.length } },
				},
			},
		} as unknown as PinTable;
		const before = forbiddenHits.length;
		const report = await downloadModel(
			MODEL,
			{ model: 'fp32' },
			{
				store: join(scratch, 'store'),
				quiet: true,
				pins,
				hubBase: hubOrigin,
				vetHop: loopbackHopVetter(hubOrigin),
				kind: 'diarization',
				commonFiles: [],
				optionalFiles: [],
			},
		);
		expect(report.ok).toBe(false);
		expect(report.errors.some((line) => /refused by the outbound guard/.test(line))).toBe(true);
		expect(forbiddenHits.slice(before)).toEqual([]);
	});

	test('an OFFLINE host (the name does not resolve) is a failed download, not a guard refusal (review F4)', async () => {
		const MODEL = 'zz-vetted/offline';
		const REVISION = 'c'.repeat(40);
		const pins = {
			models: {
				[MODEL]: {
					revision: REVISION,
					files: { 'onnx/model.onnx': { sha256: 'b'.repeat(64), size: WEIGHTS.length } },
				},
			},
		} as unknown as PinTable;
		const offline: DownloadHopVetter = (location, base) =>
			vetDownloadHop(location, base, {
				lookup: async () => {
					throw Object.assign(new Error('ENOTFOUND'), { code: 'ENOTFOUND' });
				},
			});
		const report = await downloadModel(
			MODEL,
			{ model: 'fp32' },
			{
				store: join(scratch, 'store_offline'),
				quiet: true,
				pins,
				hubBase: 'https://hub.example',
				vetHop: offline,
				kind: 'diarization',
				commonFiles: [],
				optionalFiles: [],
			},
		);
		expect(report.ok).toBe(false);
		expect(report.errors.some((line) => /outbound guard/.test(line))).toBe(false);
		expect(
			report.errors.some((line) => /download failed from https:\/\/hub\.example/.test(line)),
		).toBe(true);
	});
});

// ── the installer's Bun zip download (a scripted runner, a table resolver) ──

describe('host_runtime: the Bun zip download vets GitHub’s redirect before curl dials it', () => {
	const PIN = '1.4.3';
	const roots: string[] = [];
	afterAll(() => {
		for (const root of roots) rmSync(root, { recursive: true, force: true });
	});
	const lookup = tableLookup({
		'github.com': '140.82.112.3',
		'release-assets.githubusercontent.com': '185.199.108.133',
		'evil.example': '10.0.0.7',
	});
	const vet = (location: string, base: URL | null) => vetDownloadHop(location, base, { lookup });

	/** A ctx with only what the download reads, and a runner that answers from a script. */
	function scriptedCtx(answerCurl: (argv: readonly string[]) => RunResult): {
		ctx: HostCtx;
		curls: string[][];
		/** The cached files, as the host root holds them. */
		cached: () => string[];
	} {
		const curls: string[][] = [];
		const root = mkdtempSync(join(tmpdir(), 'dedalo_vetted_bunzip_'));
		roots.push(root);
		const cache = join(root, 'var/lib/dedalo-install/bun', PIN);
		mkdirSync(cache, { recursive: true });
		const runner = {
			run: async (request: RunRequest): Promise<RunResult> => {
				if (request.argv.some((arg) => arg.endsWith('/test'))) {
					return { exitCode: 1, stdout: '', stderr: '', timedOut: false }; // not cached
				}
				curls.push([...request.argv]);
				const answer = answerCurl(request.argv);
				// curl writes what arrived — all of it, or the part before the connection broke.
				if (answer.exitCode !== 47) {
					const out = request.argv[request.argv.indexOf('-o') + 1] as string;
					writeFileSync(join(root, out), answer.exitCode === 0 ? 'whole' : 'half');
				}
				return answer;
			},
		};
		const ctx = {
			row: osRowById('debian13'),
			paths: { bunDir: `/opt/dedalo/bun/${PIN}`, user: 'dedalo', group: 'dedalo' },
			facts: { arch: 'x86_64', avx2: true },
			secrets: {},
			runner,
			fs: hostFs(root),
		} as unknown as HostCtx;
		return { ctx, curls, cached: () => readdirSync(cache) };
	}

	const redirected = (to: string): RunResult => ({
		exitCode: 47,
		stdout: `302 ${to}`,
		stderr: '',
		timedOut: false,
	});

	test('a redirect to a private address refuses the step; no request names it', async () => {
		const { ctx, curls } = scriptedCtx(() => redirected('https://evil.example/bun.zip'));
		const error = await refusal(downloadBunZip(ctx, vet));
		expect(error instanceof DedaloError && error.code).toBe('install.step_failed');
		expect(curls).toHaveLength(1);
		expect(curls.flat().some((arg) => arg.includes('evil.example'))).toBe(false);
	});

	test('an admitted chain pins EVERY hop to its vetted address and follows nothing in curl', async () => {
		const { ctx, curls } = scriptedCtx((argv) =>
			argv.some((arg) => arg.startsWith('https://github.com/'))
				? redirected('https://release-assets.githubusercontent.com/x/bun-linux-x64.zip?sig=1')
				: { exitCode: 0, stdout: '200 ', stderr: '', timedOut: false },
		);
		await downloadBunZip(ctx, vet);
		expect(curls).toHaveLength(2);
		const [first, second] = curls.map((argv) => argv.join(' '));
		expect(first).toContain('--resolve github.com:443:140.82.112.3');
		expect(first).toContain(`/oven-sh/bun/releases/download/bun-v${PIN}/bun-linux-x64.zip`);
		expect(second).toContain('--resolve release-assets.githubusercontent.com:443:185.199.108.133');
		for (const argv of [first, second]) {
			expect(argv).toContain('-L --max-redirs 0');
			expect(argv).toContain('--noproxy *');
			expect(argv?.split(' '), 'curl URL globbing must be off (-g)').toContain('-g');
			expect(argv).toContain('--proto =https');
		}
	});

	test('a download that broke off never takes the cached name, which a later run would trust (RDA-1560)', async () => {
		const answer = (exitCode: number) => (): RunResult => ({
			exitCode,
			stdout: '200 ',
			stderr: '',
			timedOut: false,
		});
		const broken = scriptedCtx(answer(18));
		await expect(downloadBunZip(broken.ctx, vet)).rejects.toBeDefined();
		expect(broken.curls).toHaveLength(1);
		expect(broken.cached()).not.toContain('bun-linux-x64.zip');
		const whole = scriptedCtx(answer(0));
		await downloadBunZip(whole.ctx, vet);
		expect(whole.cached()).toEqual(['bun-linux-x64.zip']);
	});
});
